"""Unified app-wide pulse endpoint (`GET /api/pulse`).

Replaces independent polling timers across Layout, Chat, Requests, Subtitles,
and Admin with one lightweight poll returning deterministic `hashlib` revision
hashes (`rev`), badge counts, per-user live progress ticks, and server-paced
`next_ms`. Makes zero upstream network calls.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from fastapi import APIRouter, Depends
from sqlmodel import Session, col, desc, func, select

from app import subtitles as subtitles_service
from app.auth.deps import get_current_user
from app.db import run_db
from app.integrations.download_health import diagnose_arr_record
from app.models import Escalation, RequestAudit, Role, SubtitleRequest, User
from app.services.live_snapshot import filter_user_live_state, live_collector
from app.services.request_state import compute_has_live_speed, derive_request_state

router = APIRouter(tags=["pulse"])

PULSE_ACTIVE_NEXT_MS = 5000
PULSE_IDLE_NEXT_MS = 15000


def _short_rev(payload: Any) -> str:
    """Deterministic 8-char hex revision hash (process-stable via hashlib)."""
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]


def _extract_eta_seconds(item: dict[str, Any]) -> int | None:
    eta_sec = item.get("eta_seconds")
    if isinstance(eta_sec, (int, float)) and not isinstance(eta_sec, bool) and eta_sec >= 0:
        return int(eta_sec)
    return None


@router.get("/pulse")
async def get_pulse(
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return lightweight app-wide revision hashes, badge counts, and live progress ticks."""
    live_collector.note_viewer_activity()
    snap = live_collector.snapshot()
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()

    (
        active_downloads,
        radarr_queue,
        sonarr_queue,
        _radarr_tags,
        _sonarr_tags,
        _degraded,
        _maintenance,
    ) = filter_user_live_state(snap, username=username, is_admin=is_admin)

    def _load_db_fingerprint(session: Session) -> dict[str, Any]:
        audit_rows = session.exec(
            select(RequestAudit.id, RequestAudit.result, RequestAudit.title)
            .where(RequestAudit.user_id == user.id)
            .order_by(desc(RequestAudit.created_at), desc(RequestAudit.id))
            .limit(40)
        ).all()
        sub_rows = session.exec(
            select(SubtitleRequest.id, SubtitleRequest.status, SubtitleRequest.seen_at)
            .where(SubtitleRequest.user_id == user.id)
            .order_by(desc(SubtitleRequest.created_at), desc(SubtitleRequest.id))
            .limit(40)
        ).all()
        subtitles_unseen = subtitles_service.unseen_count(session, user)

        open_escalations = 0
        if is_admin:
            open_escalations = int(
                session.exec(
                    select(func.count(col(Escalation.id))).where(Escalation.status == "open")
                ).one()
                or 0
            )

        return {
            "audits": [(row_id, result) for row_id, result, _title in audit_rows],
            "subtitles": [
                (row_id, st, seen_at.isoformat() if seen_at is not None else None)
                for row_id, st, seen_at in sub_rows
            ],
            "subtitles_unseen": int(subtitles_unseen),
            "open_escalations": open_escalations,
        }

    db_fp = await run_db(_load_db_fingerprint)

    live_ticks: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    stuck_count = 0

    for dl in active_downloads:
        t_hash = str(dl.get("hash") or "").strip().lower()
        req_id = f"dl-{t_hash}" if t_hash else f"dl-{dl.get('name') or 'unknown'}"
        if req_id in seen_ids:
            continue
        seen_ids.add(req_id)
        derived = derive_request_state(dl)
        if derived["code"] == "stuck":
            stuck_count += 1
        live_ticks.append(
            {
                "request_id": req_id,
                "title": str(dl.get("title") or dl.get("name") or ""),
                "state": derived["code"],
                "pct": round(float(dl.get("progress") or 0.0), 1),
                "eta_s": _extract_eta_seconds(dl),
                "has_live_speed": compute_has_live_speed(dl),
            }
        )

    for prefix, queue_records in (("radarr-q", radarr_queue), ("sonarr-q", sonarr_queue)):
        for rec in queue_records:
            did = str(rec.get("downloadId") or "").strip().lower()
            if did and f"dl-{did}" in seen_ids:
                continue
            qid = rec.get("id")
            req_id = f"{prefix}-{qid}" if qid is not None else f"{prefix}-{did or 'unknown'}"
            if req_id in seen_ids:
                continue
            seen_ids.add(req_id)
            size = float(rec.get("size") or 0.0)
            left = float(rec.get("sizeleft") or 0.0)
            pct = round(max(0.0, min(100.0, ((size - left) / size) * 100.0)), 1) if size > 0 else 0.0
            verdict = diagnose_arr_record(rec)
            row_like = {
                "status": "stuck" if verdict else "downloading",
                "stuck": bool(verdict),
                "stuck_reason": verdict[0] if verdict else None,
                "progress": pct,
                "download_speed": None,
            }
            derived = derive_request_state(row_like)
            if derived["code"] == "stuck":
                stuck_count += 1
            meta = rec.get("movie") or rec.get("series") or {}
            live_ticks.append(
                {
                    "request_id": req_id,
                    "title": str(meta.get("title") or rec.get("title") or ""),
                    "state": derived["code"],
                    "pct": pct,
                    "eta_s": None,
                    "has_live_speed": False,
                }
            )

    attention_count = (db_fp["open_escalations"] if is_admin else 0) + stuck_count
    requests_rev = _short_rev(
        {
            "audits": db_fp["audits"],
            "live": [
                (t["request_id"], t["state"], int(t["pct"] // 5))
                for t in live_ticks
            ],
        }
    )
    subtitles_rev = _short_rev(
        {
            "rows": db_fp["subtitles"],
            "unseen": db_fp["subtitles_unseen"],
        }
    )
    attention_rev = _short_rev(
        {
            "escalations": db_fp["open_escalations"],
            "stuck": stuck_count,
        }
    )

    next_ms = PULSE_ACTIVE_NEXT_MS if live_ticks else PULSE_IDLE_NEXT_MS

    return {
        "rev": {
            "requests": requests_rev,
            "subtitles": subtitles_rev,
            "attention": attention_rev,
        },
        "badges": {
            "subtitles_unseen": db_fp["subtitles_unseen"],
            "attention": attention_count,
        },
        "live": live_ticks,
        "as_of": {
            "torrents": snap.torrents.as_of,
            "radarr_queue": snap.radarr_queue.as_of,
            "sonarr_queue": snap.sonarr_queue.as_of,
        },
        "next_ms": next_ms,
    }
