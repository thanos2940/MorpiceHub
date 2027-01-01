"""Personal Requests Hub endpoints.

Allows authenticated users to:
- View all personal requests, downloads, queue status, and completed items (/me)
- Search Plex Discover for candidate movies and TV shows (/search)
- Request new media by adding to Plex Watchlist and audit log (/create)
- Cancel uncompleted requests (/cancel)
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from typing import Any, Literal, NamedTuple

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlalchemy import func, union_all
from sqlmodel import Session, and_, col, desc, or_, select

from app.auth.deps import get_current_user
from app.config import settings
from app.db import run_db
from app.errors import StructuredHTTPException, map_integration_error
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationCallResult,
    IntegrationError,
    NotConfigured,
    ServiceMaintenanceError,
    call_integration,
    ensure_maintenance_state_loaded,
    is_service_in_maintenance,
    log_integration_failure,
    record_maintenance,
    sanitize_error_message,
    scoped_request_deadline,
)
from app.integrations.downloads import (
    get_filtered_download_telemetry,
    is_arr_record_downloading,
    is_arr_record_importing,
)
from app.integrations.download_health import (
    diagnose_arr_record,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import (
    pulsarr,
    resolve_pulsarr_user_id,
)
from app.integrations.qbittorrent import qbittorrent
from app.media_requests import (
    _AvailabilityIndex,
    _DownloadIndex,
    _QueueIndex as _BaseQueueIndex,
    _download_item_status,
    _is_active_queue_record,
    _match_queue_record,
    _matches_title,
    _media_types_compatible,
    _normalize_media_type,
    _normalize_title,
    _progress,
    _queue_stuck_info,
    _resolve_plex_url,
    _select_best_queue_match,
    _strip_episode_suffix,
    _title_tokens,
    build_availability_index,
    dispatch_arr_auto_search,
    fetch_upcoming_and_recent,
    is_media_available_on_server,
    is_media_complete_on_server,
    remove_watchlist_request,
    resolve_media_completion_and_queue_status,
    submit_watchlist_request,
    track_plex_availability_degraded,
    warm_plex_lookups,
)
from app.models import (
    ACTIVE_AUDIT_RESULTS,
    RequestAudit,
    Role,
    SharedMutationAudit,
    User,
    ensure_utc,
)
from app.redaction import redact_secrets
from app.resilience import run_bounded_batch
from app.security import decrypt_token
from app.services.live_snapshot import filter_user_live_state, live_collector
from app.services.request_state import enrich_request_item_state

log = logging.getLogger(__name__)

router = APIRouter(prefix="/requests", tags=["requests"])


class SearchRequest(BaseModel):
    query: str
    media_type: str | None = None


class CreateRequest(BaseModel):
    rating_key: str
    title: str
    media_type: str
    year: int | None = None
    thumb: str | None = None


class AutoSearchRequest(BaseModel):
    title: str
    media_type: str | None = None
    year: int | None = None
    tmdb_id: int | None = None
    tvdb_id: int | None = None
    season: int | None = None
    episode: int | None = None
    rating_key: str | None = None
    thumb: str | None = None
    search_now: bool = True
    request_id: int | None = None


class RescueRequest(BaseModel):
    media_server_id: str
    collection_id: int
    title: str | None = None


class WatchlistRemoveRequest(BaseModel):
    rating_key: str
    title: str | None = None


def _stuck_fields(download: dict | None, *, is_admin: bool = False) -> dict[str, Any]:
    """Carry a download's stuck verdict onto the request row it belongs to.

    The Requests page is where someone goes to ask "where is the film I asked
    for?", so a request whose download failed has to answer that question here
    rather than silently sitting on "downloading" forever.

    Raw upstream error details (`stuck_detail`) are strictly admin-only so
    non-admin users never receive server paths or upstream client errors.
    """
    if not download or not download.get("stuck"):
        return {
            "stuck_reason": None,
            "stuck_message": None,
            "stuck_for_seconds": None,
            "needs_owner": False,
        }
    fields: dict[str, Any] = {
        "stuck_reason": download.get("stuck_reason"),
        "stuck_message": download.get("stuck_message"),
        "stuck_for_seconds": download.get("stuck_for_seconds"),
        "needs_owner": bool(download.get("needs_owner")),
    }
    if is_admin and download.get("stuck_detail"):
        fields["stuck_detail"] = download["stuck_detail"]
    return fields


def _extract_timestamp(item: dict | None, *keys: str) -> str | None:
    """Return an ISO-8601 UTC timestamp from `item` if one of `keys` is present."""
    if not item:
        return None
    for key in keys:
        val = item.get(key)
        if val is None or isinstance(val, bool):
            continue
        if isinstance(val, datetime):
            return ensure_utc(val).isoformat()
        if isinstance(val, (int, float)):
            if val > 0:
                return datetime.fromtimestamp(val, tz=UTC).isoformat()
            continue
        if isinstance(val, str):
            text = val.strip()
            if text:
                return text
    return None


def _has_scoped_title(
    title_keys: set[tuple[str | None, str]],
    media_type: str | None,
    norm_title: str,
) -> bool:
    """Check whether ``(media_type, norm_title)`` is present with untyped fallback."""
    if not norm_title:
        return False
    norm_mt = _normalize_media_type(media_type)
    if (norm_mt, norm_title) in title_keys:
        return True
    if norm_mt is None:
        return any(t == norm_title for _, t in title_keys)
    return (None, norm_title) in title_keys


class _WatchlistIndex:
    """Index Plex Watchlist items by rating_key, normalized title, and title tokens."""

    def __init__(self, watchlist_items: list[dict[str, Any]]) -> None:
        self._by_rating_key: dict[str, dict[str, Any]] = {}
        self._by_norm_title: dict[str, list[dict[str, Any]]] = {}
        self._by_token: dict[str, list[tuple[int, dict[str, Any]]]] = {}
        for idx, wl in enumerate(watchlist_items):
            rk = wl.get("rating_key")
            if rk is not None:
                rk_str = str(rk)
                if rk_str and rk_str not in self._by_rating_key:
                    self._by_rating_key[rk_str] = wl
            wl_title = wl.get("title") or ""
            norm = _normalize_title(wl_title)
            if norm:
                self._by_norm_title.setdefault(norm, []).append(wl)
            seen_tokens: set[str] = set()
            for tok in _title_tokens(wl_title):
                if tok in seen_tokens:
                    continue
                seen_tokens.add(tok)
                self._by_token.setdefault(tok, []).append((idx, wl))

    def find(
        self,
        external_id: Any,
        title: str,
        *,
        media_type: str | None = None,
    ) -> dict[str, Any] | None:
        if external_id:
            rk_match = self._by_rating_key.get(str(external_id))
            if rk_match is not None and _media_types_compatible(
                media_type, rk_match.get("media_type")
            ):
                return rk_match
        norm = _normalize_title(title)
        if not norm:
            return None
        for wl in self._by_norm_title.get(norm, ()):
            if _media_types_compatible(media_type, wl.get("media_type")):
                return wl
        candidates: dict[int, dict[str, Any]] = {}
        for tok in _title_tokens(title):
            for idx, wl in self._by_token.get(tok, ()):
                candidates.setdefault(idx, wl)
        for idx in sorted(candidates):
            wl = candidates[idx]
            if _media_types_compatible(media_type, wl.get("media_type")) and _matches_title(
                title, wl.get("title") or ""
            ):
                return wl
        return None


class _QueueIndex(_BaseQueueIndex):
    """Router-scoped `_QueueIndex` that delegates diagnosis via module-level `diagnose_arr_record`."""

    def find(self, title: str, media_type: str | None) -> dict[str, Any] | None:
        return _select_best_queue_match(
            self.find_matches(title, media_type),
            diagnose_fn=diagnose_arr_record,
        )


class _PendingItemIndex:
    """Index Pulsarr pending items by rating_key, normalized title, and title tokens."""

    def __init__(self, pending_items: list[dict[str, Any]] | None) -> None:
        self._entries: list[tuple[dict[str, Any], str, str, str]] = []
        self._by_rating_key: dict[str, int] = {}
        self._by_norm_title: dict[str, list[int]] = {}
        self._by_token: dict[str, list[int]] = {}
        for pending in pending_items or ():
            if not isinstance(pending, dict):
                continue
            idx = len(self._entries)
            p_rk = str(pending.get("rating_key") or "").strip()
            p_title = str(pending.get("title") or "").strip()
            norm = _normalize_title(p_title) if p_title else ""
            self._entries.append((pending, p_rk, p_title, norm))
            if p_rk and p_rk not in self._by_rating_key:
                self._by_rating_key[p_rk] = idx
            if norm:
                self._by_norm_title.setdefault(norm, []).append(idx)
                seen_tokens: set[str] = set()
                for tok in _title_tokens(p_title):
                    if tok in seen_tokens:
                        continue
                    seen_tokens.add(tok)
                    self._by_token.setdefault(tok, []).append(idx)

    def find(self, rating_key: str | None, title: str) -> dict[str, Any] | None:
        if not self._entries:
            return None
        rk_str = str(rating_key).strip() if rating_key is not None else ""
        cand_indices: set[int] = set()
        if rk_str:
            rk_idx = self._by_rating_key.get(rk_str)
            if rk_idx is not None:
                cand_indices.add(rk_idx)
        norm = _normalize_title(title) if title else ""
        if norm:
            cand_indices.update(self._by_norm_title.get(norm, ()))
            for tok in _title_tokens(title):
                cand_indices.update(self._by_token.get(tok, ()))
        for idx in sorted(cand_indices):
            pending, p_rk, p_title, p_norm = self._entries[idx]
            if rk_str and p_rk and rk_str == p_rk:
                return pending
            if title and p_title and (p_norm == norm or _matches_title(title, p_title)):
                return pending
        return None


@router.get("/leaving-soon")
async def leaving_soon(_: User = Depends(get_current_user)) -> dict[str, Any]:
    """Items currently scheduled for Maintainerr cleanup."""
    if not maintainerr.configured:
        return {"configured": False, "items": [], "degraded": {}, "maintenance": []}
    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    outcome = await call_integration(
        "maintainerr",
        maintainerr.get_leaving_soon,
        default=[],
        degraded=degraded,
        maintenance=maintenance,
        logger=log,
        context="Maintainerr leaving-soon fetch",
    )
    return {
        "configured": True,
        "items": outcome.value,
        "degraded": degraded,
        "maintenance": maintenance,
    }


# Shared deadline for POST /requests/leaving-soon/rescue (Maintainerr POST +
# DELETE plus optional Plex metadata enrichment). Kept strictly below
# frontend MULTI_HOP_MUTATION_TIMEOUT_MS (45s) with transport headroom.
LEAVING_SOON_RESCUE_DEADLINE_SECONDS = 30.0
# Short cap for the non-fatal Plex metadata lookup so a slow Plex server cannot
# stall a completed Maintainerr rescue.
LEAVING_SOON_RESCUE_METADATA_DEADLINE_SECONDS = 3.0


@router.post("/leaving-soon/rescue")
async def rescue_leaving_soon(
    payload: RescueRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Save an item from Maintainerr's upcoming deletion list."""
    if not maintainerr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="cleanup_service_not_configured",
            detail="Cleanup protection is not configured on this server.",
        )
    with scoped_request_deadline(LEAVING_SOON_RESCUE_DEADLINE_SECONDS):
        try:
            res = await maintainerr.rescue_item(payload.media_server_id, payload.collection_id)
        except IntegrationError as exc:
            raise map_integration_error(
                exc,
                fallback_error_code="rescue_failed",
                fallback_detail="Could not save this title right now.",
                logger=log,
                log_context=(
                    f"Maintainerr rescue failed for user {user.username} "
                    f"(media={payload.media_server_id}, collection={payload.collection_id})"
                ),
            ) from exc

        resolved_title = (payload.title or "").strip() or None
        resolved_media_type: str | None = None
        if plex.configured and payload.media_server_id:
            try:
                with scoped_request_deadline(LEAVING_SOON_RESCUE_METADATA_DEADLINE_SECONDS):
                    meta = await plex.get_metadata(str(payload.media_server_id))
                if isinstance(meta, dict):
                    resolved_title = resolved_title or meta.get("title")
                    resolved_media_type = meta.get("media_type")
            except Exception:  # noqa: BLE001
                pass

    mutation = SharedMutationAudit(
        user_id=user.id or 0,
        kind="maintainerr_rescue",
        title=resolved_title or f"Plex #{payload.media_server_id}",
        media_type=resolved_media_type,
        detail_json=json.dumps(
            {
                "media_server_id": str(payload.media_server_id),
                "collection_id": int(payload.collection_id),
            },
            ensure_ascii=False,
        ),
        revert_data_json=json.dumps(
            {
                "media_server_id": str(payload.media_server_id),
                "collection_id": int(payload.collection_id),
            },
            ensure_ascii=False,
        ),
    )
    def _persist_rescue(session: Session) -> None:
        session.add(mutation)
        session.commit()

    await run_db(_persist_rescue)

    log.info(
        "User %s rescued Maintainerr item %s (collection %s, title=%r)",
        user.username, payload.media_server_id, payload.collection_id, resolved_title,
    )
    return {"ok": True, **res}


@router.get("/upcoming")
async def upcoming_and_recent(
    days: int = 14,
    limit: int = 12,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return recently added Plex items plus upcoming Radarr/Sonarr calendar releases."""
    safe_days = max(1, min(int(days), 60))
    safe_limit = max(1, min(int(limit), 50))
    return await fetch_upcoming_and_recent(
        days=safe_days,
        limit=safe_limit,
        include_recent=True,
        include_upcoming=True,
        missing_title_fallback="Unknown",
    )


@router.post("/watchlist/remove")
async def remove_watchlist_item(
    payload: WatchlistRemoveRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Remove an item from the caller's Plex Watchlist (including completed items) to free slots."""
    rk = (payload.rating_key or "").strip()
    if not rk:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_rating_key",
            detail="Missing or invalid rating_key",
        )
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="plex_token_missing",
            detail="Plex auth token is missing or rotated. Please re-login.",
        )

    try:
        return await remove_watchlist_request(
            user,
            None,
            rating_key=rk,
            plex_token=plex_token,
            title=payload.title,
            preserve_terminal_external_id_audits=True,
            cache_targets=(
                "get_user_watchlist",
                "get_quota_status",
                "get_pending_held_count",
            ),
            refresh_quota=True,
        )
    except IntegrationError as exc:
        raise map_integration_error(
            exc,
            fallback_error_code="watchlist_remove_failed",
            fallback_detail="Failed to remove from watchlist.",
            logger=log,
            log_context=f"Failed to remove rating_key={rk} from Plex watchlist for user {user.username}",
            fallback_log_level=logging.ERROR,
        ) from exc
    except Exception as exc:
        log.error(
            "Failed to remove rating_key=%s from Plex watchlist for user %s: %s",
            rk,
            user.username,
            redact_secrets(str(exc)),
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="watchlist_remove_failed",
            detail="Failed to remove from watchlist.",
        ) from exc


def _is_show_media_type(media_type: str | None) -> bool:
    return (media_type or "").strip().lower() in {"show", "series"}


class _AuditProjection(NamedTuple):
    """Lightweight RequestAudit columns for rows beyond the hydrated page."""

    id: int
    title: str
    media_type: str
    result: str


def _is_terminal_audit(audit: RequestAudit | _AuditProjection) -> bool:
    """Return True when a historical RequestAudit row needs no live upstream calls."""
    result = (audit.result or "").strip().lower()
    if result in {"cancelled", "rejected"}:
        return True
    return result == "completed" and not _is_show_media_type(audit.media_type)


def _can_be_held_audit(audit: RequestAudit) -> bool:
    """Return True when a non-terminal RequestAudit row can still resolve a held_reason."""
    result = (audit.result or "").strip().lower()
    return result not in {"cancelled", "rejected", "completed"}


def _resolve_held_reason(
    *,
    status_val: str,
    in_library: bool,
    has_file: bool,
    title: str,
    media_type: str,
    rating_key: str | None,
    limit_summary: dict[str, Any] | None,
    explicitly_held: bool = False,
    pending_index: _PendingItemIndex | None = None,
) -> str | None:
    """Return the hold reason ('quota_exceeded' | 'watchlist_cap' | 'pending_approval') if held."""
    if not limit_summary or in_library or has_file or status_val not in {"queued", "submitted"}:
        return None

    mt = "show" if (media_type or "").strip().lower() in {"show", "series"} else "movie"
    meter = limit_summary.get(mt) if isinstance(limit_summary.get(mt), dict) else None

    def _meter_reason(default_reason: str = "pending_approval") -> str:
        if meter:
            if meter.get("exceeded"):
                return "quota_exceeded"
            if meter.get("watchlist_cap_exceeded"):
                return "watchlist_cap"
        return default_reason

    matched_pending: dict[str, Any] | None = None
    if pending_index is not None:
        matched_pending = pending_index.find(rating_key, title)
    else:
        rk_str = str(rating_key).strip() if rating_key is not None else ""
        for pending in limit_summary.get("pending_items") or []:
            p_rk = str(pending.get("rating_key") or "").strip()
            p_title = str(pending.get("title") or "").strip()
            if (rk_str and p_rk and rk_str == p_rk) or (
                title and p_title and _matches_title(title, p_title)
            ):
                matched_pending = pending
                break

    if matched_pending is not None:
        p_status = str(matched_pending.get("status") or "").strip().lower()
        fallback = "quota_exceeded" if p_status == "quota_exceeded" else "pending_approval"
        return _meter_reason(fallback)

    if explicitly_held:
        return _meter_reason("quota_exceeded")

    return None


_AUDIT_PROJECTION_MIN_BATCH = 64
_AUDIT_PROJECTION_MAX_BATCH = 250


def _fetch_paginated_audit_records(
    db_session: Session,
    *,
    user_id: int | None,
    effective_limit: int,
    effective_offset: int,
    older_non_terminal: list[_AuditProjection] | None = None,
) -> tuple[list[RequestAudit], bool, set[tuple[str | None, str]], set[str]]:
    """Paginate lightweight RequestAudit projections and hydrate only the final page.

    Queries only ``(id, title, external_id, result, created_at, media_type)`` in
    bounded ``LIMIT`` batches ordered by ``(created_at DESC, id DESC)`` with a
    strict ``(created_at, id)`` keyset cursor so SQLite uses
    ``ix_request_audit_user_id_created_at`` without reading ``detail`` payloads
    or hydrating full ORM objects for non-page rows.

    - Always exits early once ``effective_offset + effective_limit + 1`` unique
      audit IDs are collected (both on page 1 and on later pages).
    - When ``effective_offset == 0`` and older rows may exist past the page-1
      cutoff, runs a single separate indexed query against
      ``ix_request_audit_user_id_result_created_at`` to load older non-terminal
      projections for ``all_audit_titles``, ``all_audit_external_ids``, and
      ``older_non_terminal`` while respecting keys already seen on page 1.
    - Hydrates full ``RequestAudit`` ORM rows via a single ``WHERE id IN (...)``
      query only for the final ``page_ids`` slice (skipped if empty).
    """
    if user_id is None:
        return [], False, set(), set()

    max_unique = effective_offset + effective_limit + 1
    collect_all_keys = effective_offset == 0

    deduped_ids: list[int] = []
    seen_audit_keys: set[tuple[str | None, str]] = set()
    seen_norm_titles: set[tuple[str | None, str]] = set()
    all_audit_titles: set[tuple[str | None, str]] = set()
    all_audit_external_ids: set[str] = set()

    unique_seen = 0
    cursor: tuple[datetime, int] | None = None
    cutoff_cursor: tuple[datetime, int] | None = None
    has_older_rows = False
    done = False

    while not done:
        remaining = max_unique - len(deduped_ids)
        batch_limit = min(
            max(remaining, _AUDIT_PROJECTION_MIN_BATCH),
            _AUDIT_PROJECTION_MAX_BATCH,
        )

        proj_stmt = select(
            col(RequestAudit.id),
            col(RequestAudit.title),
            col(RequestAudit.external_id),
            col(RequestAudit.result),
            col(RequestAudit.created_at),
            col(RequestAudit.media_type),
        ).where(RequestAudit.user_id == user_id)

        if cursor is not None:
            cursor_created_at, cursor_id = cursor
            proj_stmt = proj_stmt.where(
                and_(
                    col(RequestAudit.created_at) <= cursor_created_at,
                    or_(
                        col(RequestAudit.created_at) < cursor_created_at,
                        col(RequestAudit.id) < cursor_id,
                    ),
                )
            )

        proj_stmt = proj_stmt.order_by(
            desc(col(RequestAudit.created_at)),
            desc(col(RequestAudit.id)),
        ).limit(batch_limit)

        batch = list(db_session.exec(proj_stmt).all())
        if not batch:
            break

        for idx, (audit_id, title, external_id, result, row_created_at, media_type) in enumerate(
            batch
        ):
            if audit_id is None:
                continue
            norm_title = _normalize_title(title)
            norm_mt = _normalize_media_type(media_type)
            title_key = (norm_mt, norm_title) if norm_title else None
            ext_id = str(external_id).strip() if external_id else ""
            dedup_key = (norm_mt, f"ext:{ext_id}") if ext_id else title_key

            if (dedup_key and dedup_key in seen_audit_keys) or (
                title_key and title_key in seen_norm_titles
            ):
                continue

            if dedup_key:
                seen_audit_keys.add(dedup_key)
            if title_key:
                seen_norm_titles.add(title_key)

            if collect_all_keys:
                norm_result = (result or "").strip().lower()
                if norm_result not in {"cancelled", "rejected", "completed"}:
                    if title_key:
                        all_audit_titles.add(title_key)
                    if ext_id:
                        all_audit_external_ids.add(ext_id)

            if (
                collect_all_keys
                and older_non_terminal is not None
                and unique_seen >= effective_limit
            ):
                projection = _AuditProjection(audit_id, title, media_type, result)
                if not _is_terminal_audit(projection):
                    older_non_terminal.append(projection)
            unique_seen += 1

            deduped_ids.append(audit_id)
            if len(deduped_ids) >= max_unique:
                cutoff_cursor = (row_created_at, audit_id)
                has_older_rows = len(batch) == batch_limit or idx < len(batch) - 1
                done = True
                break

        if done or len(batch) < batch_limit:
            break

        last_id = batch[-1][0]
        last_created_at = batch[-1][4]
        if last_id is None:
            break
        cursor = (last_created_at, last_id)

    if collect_all_keys and has_older_rows and cutoff_cursor is not None:
        cutoff_created_at, cutoff_id = cutoff_cursor
        active_stmt = (
            select(
                col(RequestAudit.id),
                col(RequestAudit.title),
                col(RequestAudit.external_id),
                col(RequestAudit.result),
                col(RequestAudit.created_at),
                col(RequestAudit.media_type),
            )
            .where(RequestAudit.user_id == user_id)
            .where(col(RequestAudit.result).in_(ACTIVE_AUDIT_RESULTS))
            .where(col(RequestAudit.created_at) <= cutoff_created_at)
        )
        if older_non_terminal is not None:
            completed_shows_stmt = (
                select(
                    col(RequestAudit.id),
                    col(RequestAudit.title),
                    col(RequestAudit.external_id),
                    col(RequestAudit.result),
                    col(RequestAudit.created_at),
                    col(RequestAudit.media_type),
                )
                .where(RequestAudit.user_id == user_id)
                .where(RequestAudit.result == "completed")
                .where(func.lower(col(RequestAudit.media_type)).in_(("show", "series")))
                .where(col(RequestAudit.created_at) <= cutoff_created_at)
            )
            non_terminal_rows = list(
                db_session.exec(union_all(active_stmt, completed_shows_stmt)).all()
            )
        else:
            non_terminal_rows = list(db_session.exec(active_stmt).all())

        non_terminal_rows.sort(
            key=lambda row: (ensure_utc(row[4]), row[0] if row[0] is not None else -1),
            reverse=True,
        )
        cutoff_created_utc = ensure_utc(cutoff_created_at)
        for audit_id, title, external_id, result, row_created_at, media_type in non_terminal_rows:
            if audit_id is None:
                continue
            row_created_utc = ensure_utc(row_created_at)
            if row_created_utc > cutoff_created_utc or (
                row_created_utc == cutoff_created_utc and audit_id >= cutoff_id
            ):
                continue

            norm_title = _normalize_title(title)
            ext_id = str(external_id).strip() if external_id else ""
            norm_mt = _normalize_media_type(media_type)
            title_key = (norm_mt, norm_title) if norm_title else None
            dedup_key = (norm_mt, f"ext:{ext_id}") if ext_id else title_key

            if (dedup_key and dedup_key in seen_audit_keys) or (
                title_key and title_key in seen_norm_titles
            ):
                continue

            if dedup_key:
                seen_audit_keys.add(dedup_key)
            if title_key:
                seen_norm_titles.add(title_key)

            norm_result = (result or "").strip().lower()
            if norm_result not in {"cancelled", "rejected", "completed"}:
                if title_key:
                    all_audit_titles.add(title_key)
                if ext_id:
                    all_audit_external_ids.add(ext_id)

            if older_non_terminal is not None:
                projection = _AuditProjection(audit_id, title, media_type, result)
                if not _is_terminal_audit(projection):
                    older_non_terminal.append(projection)

    sliced_ids = deduped_ids[effective_offset : effective_offset + effective_limit + 1]
    has_more = len(sliced_ids) > effective_limit
    page_ids = sliced_ids[:effective_limit]

    if not page_ids:
        return [], has_more, all_audit_titles, all_audit_external_ids

    hydrate_stmt = select(RequestAudit).where(col(RequestAudit.id).in_(page_ids))
    rows_by_id = {
        row.id: row
        for row in db_session.exec(hydrate_stmt).all()
        if row.id is not None
    }
    audit_records = [rows_by_id[aid] for aid in page_ids if aid in rows_by_id]
    return audit_records, has_more, all_audit_titles, all_audit_external_ids


def _download_card_identity(dl: dict[str, Any]) -> tuple[str, str, int | None]:
    """Derive ``(dl_name, dl_media_type, dl_season)`` consistently for download cards."""
    dl_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or "Unknown"
    dl_media_type = dl.get("media_type") or ("movie" if " - S" not in dl_name else "show")
    dl_season = dl.get("season")
    return dl_name, dl_media_type, dl_season


def _synthetic_download_id(
    dl: dict[str, Any],
    *,
    dl_name: str,
    dl_media_type: str,
    dl_season: int | None,
) -> str:
    """Return a stable synthetic ID for an unmatched download item.

    Uses the download hash when available; otherwise derives a deterministic
    digest from normalized title, media type, and season so downloads without a
    hash never collide on ``dl-unknown``.
    """
    raw_hash = str(dl.get("hash") or "").strip()
    if raw_hash:
        return f"dl-{raw_hash}"
    norm_title = _normalize_title(dl_name) or "untitled"
    media_part = (dl_media_type or "movie").strip().lower() or "movie"
    season_part = str(dl_season) if dl_season is not None else "none"
    digest = hashlib.sha256(
        f"{norm_title}|{media_part}|{season_part}".encode()
    ).hexdigest()[:12]
    return f"dl-synth-{digest}"


def _synthetic_download_id_for_item(dl: dict[str, Any]) -> str:
    """Compute the synthetic request card ID for a download telemetry item."""
    dl_name, dl_media_type, dl_season = _download_card_identity(dl)
    return _synthetic_download_id(
        dl,
        dl_name=dl_name,
        dl_media_type=dl_media_type,
        dl_season=dl_season,
    )


@router.get("/me")
async def get_my_requests(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    scope: Literal["full", "live"] = Query(default="full"),
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return paginated media requests belonging to the authenticated user.

    Aggregates (for the first page, ``offset == 0``):
    - RequestAudit records submitted by this user
    - Active server downloads in qBittorrent matching this user's requests
    - Active Radarr/Sonarr queue records tagged with pulsarr-user-<username> / pulsarr-<username>
    - Items currently on the user's Plex Watchlist

    When ``scope == "live"`` (and ``offset == 0``), fetches only active download
    telemetry, user-filtered Radarr/Sonarr queue records, and non-terminal
    request audits — skipping Plex Discover watchlist, Pulsarr quota/watchlist,
    full *arr library availability index builds, and Plex deep-link resolution.

    When ``offset > 0``, returns only historical RequestAudit rows.
    """
    effective_limit = limit if isinstance(limit, int) and limit > 0 else 50
    effective_offset = offset if isinstance(offset, int) and offset >= 0 else 0
    effective_scope = scope if scope in {"full", "live"} else "full"
    is_live_scope = effective_scope == "live" and effective_offset == 0

    plex_token = decrypt_token(user.plex_token_encrypted)
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()
    existing_pulsarr_uid = (
        str(user.pulsarr_user_id) if getattr(user, "pulsarr_user_id", None) else None
    )

    # 1. Paginate lightweight RequestAudit projections on a worker thread,
    #    hydrate only the final page slice, and release the SQLite connection
    #    before upstream awaits.
    older_non_terminal_audits: list[_AuditProjection] = []

    def _load_initial_audits(
        db_session: Session,
    ) -> tuple[list[RequestAudit], bool, set[str], set[str]]:
        result = _fetch_paginated_audit_records(
            db_session,
            user_id=user.id,
            effective_limit=effective_limit,
            effective_offset=effective_offset,
            older_non_terminal=older_non_terminal_audits,
        )
        ensure_maintenance_state_loaded(session=db_session)
        return result

    audit_records, has_more, all_audit_titles, all_audit_external_ids = await run_db(
        _load_initial_audits
    )

    if is_live_scope:
        audit_records = [a for a in audit_records if not _is_terminal_audit(a)]

    if effective_offset > 0 and not audit_records:
        return {"requests": [], "quota": None, "has_more": False, "degraded": {}, "maintenance": []}

    # 2. Fetch downloads, queues, user tags, the shared availability index,
    #    the watchlist, and Pulsarr quota resolution all concurrently in one gather.
    #    Keep SQLAlchemy `session` untouched inside the concurrent batch; any
    #    newly discovered `user.pulsarr_user_id` is persisted after the gather.
    active_downloads: list[dict] = []
    radarr_queue: list[dict] = []
    radarr_user_tags: set[int] = set()
    sonarr_queue: list[dict] = []
    sonarr_user_tags: set[int] = set()
    availability: _AvailabilityIndex | None = None
    watchlist_items: list[dict] = []
    limit_summary: dict[str, Any] | None = None
    resolved_pulsarr_uid: str | None = None

    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    async def _fetch_pulsarr_quota() -> tuple[str | None, dict[str, Any] | None]:
        # Session-free lookup: this runs inside the gather below, so the
        # discovered id is persisted on `session` only after the gather.
        pid = existing_pulsarr_uid
        if not pid:
            pid_outcome = await call_integration(
                "pulsarr",
                lambda: resolve_pulsarr_user_id(user, raise_on_error=True),
                default=None,
                degraded=degraded,
                maintenance=maintenance,
                logger=log,
                context=f"Pulsarr user id resolution for {user.username}",
            )
            pid = pid_outcome.value
        discovered_pid = pid if pid and not existing_pulsarr_uid else None
        if not pid:
            return None, None
        summary_outcome = await call_integration(
            "pulsarr",
            lambda: pulsarr.get_user_limit_summary(pid),
            default=None,
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context=f"Quota fetch for {user.username}",
        )
        summary = summary_outcome.value
        if isinstance(summary, dict) and summary.get("degraded"):
            partial_err = sanitize_error_message(
                summary.get("degraded_reason") or "Pulsarr quota data is partially unavailable"
            )
            log.warning("Partial Pulsarr quota failure for %s: %s", user.username, partial_err)
            degraded.setdefault("pulsarr", partial_err)
        return discovered_pid, summary

    use_live_snapshot = False
    if is_live_scope:
        live_collector.note_viewer_activity()
        if live_collector.is_warm():
            use_live_snapshot = True
            fetch_downloads = False
            fetch_radarr = False
            fetch_sonarr = False
            fetch_availability = False
            fetch_watchlist = False
            fetch_quota = False
        else:
            fetch_downloads = True
            fetch_radarr = radarr.configured
            fetch_sonarr = sonarr.configured
            fetch_availability = False
            fetch_watchlist = False
            fetch_quota = False
    elif effective_offset == 0:
        fetch_downloads = True
        fetch_radarr = radarr.configured
        fetch_sonarr = sonarr.configured
        fetch_availability = True
        fetch_watchlist = bool(plex_token)
        fetch_quota = pulsarr.configured
    else:
        non_terminal_audits = [a for a in audit_records if not _is_terminal_audit(a)]
        fetch_downloads = bool(non_terminal_audits)
        fetch_radarr = radarr.configured and any(
            (a.media_type or "movie").strip().lower() == "movie" for a in non_terminal_audits
        )
        fetch_sonarr = sonarr.configured and any(
            (a.media_type or "movie").strip().lower() != "movie" for a in non_terminal_audits
        )
        fetch_availability = True
        fetch_watchlist = False
        fetch_quota = pulsarr.configured and any(
            _can_be_held_audit(a) for a in non_terminal_audits
        )

    tasks: list[Any] = []
    task_keys: list[str] = []

    if fetch_downloads:
        if qbittorrent.configured and is_service_in_maintenance("qbittorrent"):
            record_maintenance(maintenance, "qbittorrent")
        tasks.append(get_filtered_download_telemetry(user))
        task_keys.append("downloads")

    if fetch_radarr:
        tasks.extend(
            [
                call_integration(
                    "radarr",
                    radarr.get_queue,
                    default=[],
                    degraded=degraded,
                    maintenance=maintenance,
                    logger=log,
                    context=f"Radarr queue fetch for {user.username}",
                ),
                call_integration(
                    "radarr",
                    lambda: radarr.get_user_tag_ids(username),
                    default=set(),
                    degraded=degraded,
                    maintenance=maintenance,
                    logger=log,
                    context=f"Radarr user tags fetch for {user.username}",
                ),
            ]
        )
        task_keys.extend(["radarr_queue", "radarr_user_tags"])
    if fetch_sonarr:
        tasks.extend(
            [
                call_integration(
                    "sonarr",
                    sonarr.get_queue,
                    default=[],
                    degraded=degraded,
                    maintenance=maintenance,
                    logger=log,
                    context=f"Sonarr queue fetch for {user.username}",
                ),
                call_integration(
                    "sonarr",
                    lambda: sonarr.get_user_tag_ids(username),
                    default=set(),
                    degraded=degraded,
                    maintenance=maintenance,
                    logger=log,
                    context=f"Sonarr user tags fetch for {user.username}",
                ),
            ]
        )
        task_keys.extend(["sonarr_queue", "sonarr_user_tags"])

    if fetch_availability:
        tasks.append(build_availability_index())
        task_keys.append("availability")

    if fetch_watchlist:
        tasks.append(
            call_integration(
                "plex_discover",
                lambda: plex_discover.get_watchlist(plex_token),
                default=[],
                degraded=degraded,
                maintenance=maintenance,
                logger=log,
                context=f"Plex watchlist fetch for {user.username}",
            )
        )
        task_keys.append("watchlist")

    if fetch_quota:
        tasks.append(
            call_integration(
                "pulsarr",
                _fetch_pulsarr_quota,
                default=(None, None),
                degraded=degraded,
                maintenance=maintenance,
                logger=log,
                context=f"Pulsarr quota fetch for {user.username}",
            )
        )
        task_keys.append("quota")

    _task_source_map = {
        "radarr_queue": "radarr",
        "radarr_user_tags": "radarr",
        "sonarr_queue": "sonarr",
        "sonarr_user_tags": "sonarr",
        "watchlist": "plex_discover",
        "quota": "pulsarr",
    }

    if use_live_snapshot:
        (
            active_downloads,
            radarr_queue,
            sonarr_queue,
            radarr_user_tags,
            sonarr_user_tags,
            snap_degraded,
            snap_maintenance,
        ) = filter_user_live_state(
            live_collector.snapshot(),
            username=username,
            is_admin=is_admin,
        )
        for src, err_msg in snap_degraded.items():
            degraded.setdefault(src, sanitize_error_message(err_msg))
        for svc in snap_maintenance:
            record_maintenance(maintenance, svc)

    results = await asyncio.gather(*tasks, return_exceptions=True) if tasks else []
    for key, res in zip(task_keys, results):
        if isinstance(res, ServiceMaintenanceError):
            source = (res.service or _task_source_map.get(key, key)).strip().lower()
            log.debug("Skipped %s for %s (%s in maintenance mode)", key, user.username, source)
            record_maintenance(maintenance, source)
            continue
        if isinstance(res, Exception):
            if key == "downloads":
                source = (
                    res.service
                    if isinstance(res, IntegrationError) and res.service
                    else "downloads"
                )
                sanitized = log_integration_failure(
                    log,
                    f"Download telemetry unavailable for {user.username}",
                    res,
                    service=source,
                )
            elif key == "availability":
                source = (
                    res.service
                    if isinstance(res, IntegrationError) and res.service
                    else "availability"
                )
                sanitized = log_integration_failure(
                    log,
                    f"Failed to fetch availability for {user.username}",
                    res,
                    service=source,
                )
            else:
                source = _task_source_map.get(key, key)
                sanitized = log_integration_failure(
                    log,
                    f"Failed to fetch {key} for {user.username}",
                    res,
                    service=source,
                )
            degraded.setdefault(source, sanitized)
            continue
        if isinstance(res, IntegrationCallResult):
            res = res.value
        if key == "downloads" and isinstance(res, dict):
            if isinstance(res.get("degraded"), dict):
                for src, err_msg in res["degraded"].items():
                    degraded.setdefault(str(src), sanitize_error_message(err_msg))
            elif (
                res.get("available") is False
                and not res.get("maintenance")
                and (qbittorrent.configured or radarr.configured or sonarr.configured)
            ):
                degraded.setdefault(
                    "downloads",
                    sanitize_error_message(res.get("reason") or "Download telemetry unavailable"),
                )
            if res.get("available"):
                active_downloads = res.get("downloads", [])
        elif key == "radarr_queue" and isinstance(res, list):
            radarr_queue = res
        elif key == "radarr_user_tags" and isinstance(res, set):
            radarr_user_tags = res
        elif key == "sonarr_queue" and isinstance(res, list):
            sonarr_queue = res
        elif key == "sonarr_user_tags" and isinstance(res, set):
            sonarr_user_tags = res
        elif key == "availability":
            availability = res
            if availability is not None and isinstance(getattr(availability, "degraded", None), dict):
                for src, err_msg in availability.degraded.items():
                    degraded.setdefault(str(src), sanitize_error_message(err_msg))
            if availability is not None and isinstance(getattr(availability, "maintenance", None), list):
                for svc in availability.maintenance:
                    record_maintenance(maintenance, str(svc))
        elif key == "watchlist" and isinstance(res, list):
            watchlist_items = res
        elif key == "quota" and isinstance(res, tuple):
            discovered_pid, summary = res
            if discovered_pid:
                resolved_pulsarr_uid = discovered_pid
            if isinstance(summary, dict):
                limit_summary = summary

    # If the index could not be built, hand the loops an empty one rather than
    # None: None makes each row try to rebuild it, so one Radarr outage would
    # turn into a failed fetch per request row. Empty means "ask Plex", which
    # is the same answer the old per-row fallback gave.
    if availability is None:
        availability = _AvailabilityIndex()

    # Index user-owned queue records and in-memory lookup tables before warming
    # Plex so page 1 can also warm any older non-terminal audits that match an
    # active download or Radarr/Sonarr queue entry.
    user_radarr_queue = []
    for r in radarr_queue or []:
        movie = r.get("movie") or {}
        movie_tags = set(movie.get("tags") or [])
        if is_admin or bool(radarr_user_tags & movie_tags):
            user_radarr_queue.append(r)

    user_sonarr_queue = []
    for s in sonarr_queue or []:
        series = s.get("series") or {}
        series_tags = set(series.get("tags") or [])
        if is_admin or bool(sonarr_user_tags & series_tags):
            user_sonarr_queue.append(s)

    watchlist_index = _WatchlistIndex(watchlist_items)
    download_index = _DownloadIndex(active_downloads)
    queue_index = _QueueIndex(user_radarr_queue, user_sonarr_queue)
    pending_index = _PendingItemIndex(
        limit_summary.get("pending_items") if isinstance(limit_summary, dict) else None
    )

    # Anything the *arr libraries already know about needs no Plex round-trip;
    # the rest (audit records, and on page 1 active/unmatched downloads,
    # pinned older active audits, and watchlist items) are fetched together so
    # the inline checks below hit cache.
    dl_lookup_titles: list[str] = []
    pinned_older_warm_titles: list[str] = []
    pinned_older_ids: list[int] = []
    if effective_offset == 0:
        for dl in active_downloads:
            dl_name, dl_media_type, _ = _download_card_identity(dl)
            dl_lookup_title = dl.get("base_title") or _strip_episode_suffix(dl_name) or dl_name
            norm_dl = _normalize_title(dl_name)
            norm_lookup = _normalize_title(dl_lookup_title)
            if _has_scoped_title(all_audit_titles, dl_media_type, norm_dl) or _has_scoped_title(
                all_audit_titles, dl_media_type, norm_lookup
            ):
                continue
            if dl_lookup_title:
                dl_lookup_titles.append(dl_lookup_title)
        if active_downloads or user_radarr_queue or user_sonarr_queue:
            for older_audit in older_non_terminal_audits:
                if download_index.has_match(
                    older_audit.title, media_type=older_audit.media_type
                ) or _is_active_queue_record(
                    _match_queue_record(
                        older_audit.title,
                        older_audit.media_type,
                        user_radarr_queue,
                        user_sonarr_queue,
                        queue_index=queue_index,
                    ),
                    media_type=older_audit.media_type,
                ):
                    pinned_older_warm_titles.append(older_audit.title)
                    pinned_older_ids.append(older_audit.id)

    if not is_live_scope:
        warm_candidates = [a.title for a in audit_records]
        if effective_offset == 0:
            wl_warm_titles = [
                w.get("title") or ""
                for w in watchlist_items
                if not _has_scoped_title(
                    all_audit_titles,
                    w.get("media_type") or "movie",
                    _normalize_title(w.get("title") or ""),
                )
                and str(w.get("rating_key") or "").strip() not in all_audit_external_ids
            ]
            warm_candidates += dl_lookup_titles + pinned_older_warm_titles + wl_warm_titles

        await warm_plex_lookups(
            [
                title
                for title in warm_candidates
                if title and not availability.has(title)
            ]
        )

    items: list[dict[str, Any]] = []
    processed_titles: set[tuple[str | None, str]] = set()
    processed_audit_titles: set[tuple[str | None, str]] = set()
    processed_external_ids: set[str] = set()
    seen_audit_keys: set[tuple[str | None, str]] = set()
    seen_dl_hashes: set[str] = set()
    matched_dl_names: set[tuple[str | None, str]] = set()

    # Process RequestAudit records first
    completed_audit_ids: list[int] = []

    async def _append_audit_item(
        audit: RequestAudit,
        *,
        prematched_dl_override: dict[str, Any] | None = None,
        prematched_queue_override: dict[str, Any] | None = None,
        require_active_status: bool = False,
    ) -> None:
        norm_title = _normalize_title(audit.title)
        norm_mt = _normalize_media_type(audit.media_type)
        title_key = (norm_mt, norm_title) if norm_title else None
        ext_id = str(audit.external_id).strip() if audit.external_id else ""
        dedup_key = (norm_mt, f"ext:{ext_id}") if ext_id else title_key
        if (dedup_key and dedup_key in seen_audit_keys) or (
            title_key and title_key in processed_titles
        ):
            return

        parsed_year: int | None = None
        parsed_thumb: str | None = None
        parsed_season: int | None = None
        parsed_episode: int | None = None
        parsed_tmdb_id: int | None = None
        parsed_tvdb_id: int | None = None
        if audit.detail:
            try:
                data = json.loads(audit.detail)
                if isinstance(data, dict):
                    parsed_year = data.get("year")
                    parsed_thumb = data.get("thumb")
                    parsed_season = data.get("season")
                    parsed_episode = data.get("episode")
                    parsed_tmdb_id = data.get("tmdb_id")
                    parsed_tvdb_id = data.get("tvdb_id")
            except Exception:
                if "year:" in audit.detail:
                    try:
                        parsed_year = int(audit.detail.split("year:")[1].strip())
                    except Exception:
                        pass

        # Check indexed watchlist for matching item to grab poster/details
        wl_match = watchlist_index.find(
            audit.external_id, audit.title, media_type=audit.media_type
        )

        if wl_match:
            parsed_thumb = parsed_thumb or wl_match.get("thumb")
            parsed_year = parsed_year or wl_match.get("year")

        status_val = "queued"
        progress_val = 0.0
        speed_val: str | None = None
        eta_val: str | None = None
        matched_dl: dict | None = None
        stuck_source: dict | None = None
        is_available = False
        is_show = (audit.media_type or "").strip().lower() in {"show", "series"}

        audit_result_norm = (audit.result or "").strip().lower()
        is_cancelled_audit = audit_result_norm in {"cancelled", "rejected"}
        is_completed_audit = audit_result_norm == "completed"
        prematched_dl: dict[str, Any] | None = prematched_dl_override
        prematched_queue: dict[str, Any] | None = prematched_queue_override
        has_live_signal = bool(prematched_dl or prematched_queue)
        if is_cancelled_audit and effective_offset == 0 and not has_live_signal:
            if wl_match:
                has_live_signal = True
            else:
                prematched_dl = download_index.pop_match(
                    audit.title, media_type=audit.media_type
                )
                if prematched_dl:
                    has_live_signal = True
                else:
                    prematched_queue = _match_queue_record(
                        audit.title,
                        audit.media_type,
                        user_radarr_queue,
                        user_sonarr_queue,
                        queue_index=queue_index,
                    )
                    has_live_signal = bool(prematched_queue)

        if is_live_scope:
            matched_dl = prematched_dl or download_index.pop_match(
                audit.title, media_type=audit.media_type
            )
            if matched_dl:
                status_val = _download_item_status(matched_dl)
                progress_val = float(matched_dl.get("progress", 0.0))
                speed_val = matched_dl.get("download_speed_human")
                eta_val = matched_dl.get("eta_human")
                stuck_source = matched_dl
            else:
                matched_queue = prematched_queue or _match_queue_record(
                    audit.title,
                    audit.media_type,
                    user_radarr_queue,
                    user_sonarr_queue,
                    queue_index=queue_index,
                )
                if not matched_queue:
                    return
                queue_stuck = _queue_stuck_info(matched_queue, media_type=audit.media_type)
                if queue_stuck:
                    status_val = "stuck"
                    stuck_source = queue_stuck
                elif is_arr_record_importing(matched_queue):
                    status_val = "importing"
                elif is_arr_record_downloading(matched_queue):
                    status_val = "downloading"
                else:
                    status_val = "queued"
                progress_val = _progress(matched_queue)
                eta_val = matched_queue.get("timeleft")
        elif is_cancelled_audit and not has_live_signal:
            status_val = "cancelled"
        else:
            # Check if already available/downloaded on server (playable file)
            with track_plex_availability_degraded() as plex_degraded_flag:
                is_available = await is_media_available_on_server(
                    title=audit.title,
                    year=parsed_year,
                    media_type=audit.media_type,
                    index=availability,
                    tmdb_id=parsed_tmdb_id,
                    tvdb_id=parsed_tvdb_id,
                )
                is_complete = (
                    await is_media_complete_on_server(
                        title=audit.title,
                        year=parsed_year,
                        media_type=audit.media_type,
                        index=availability,
                        season=parsed_season,
                        tmdb_id=parsed_tmdb_id,
                        tvdb_id=parsed_tvdb_id,
                    )
                    if is_show
                    else is_available
                )
                plex_availability_degraded = plex_degraded_flag[0]
            if not is_show and is_complete:
                status_val = "completed"
                progress_val = 100.0
                if not (require_active_status or is_cancelled_audit or is_completed_audit):
                    audit.result = "completed"
                    if audit.id is not None:
                        completed_audit_ids.append(audit.id)
            else:
                # Check active downloads first (especially for partial TV shows
                # or re-requested completed titles)
                matched_dl = prematched_dl or download_index.pop_match(
                    audit.title, media_type=audit.media_type
                )

                if matched_dl:
                    status_val = _download_item_status(matched_dl)
                    progress_val = float(matched_dl.get("progress", 0.0))
                    speed_val = matched_dl.get("download_speed_human")
                    eta_val = matched_dl.get("eta_human")
                    stuck_source = matched_dl
                else:
                    # Check Radarr / Sonarr queue
                    matched_queue = prematched_queue or _match_queue_record(
                        audit.title,
                        audit.media_type,
                        user_radarr_queue,
                        user_sonarr_queue,
                        queue_index=queue_index,
                    )

                    if matched_queue:
                        queue_stuck = _queue_stuck_info(matched_queue, media_type=audit.media_type)
                        if queue_stuck:
                            status_val = "stuck"
                            stuck_source = queue_stuck
                        elif is_arr_record_importing(matched_queue):
                            status_val = "importing"
                        elif is_arr_record_downloading(matched_queue):
                            status_val = "downloading"
                        else:
                            status_val = "queued"
                        progress_val = _progress(matched_queue)
                        eta_val = matched_queue.get("timeleft")
                    elif is_complete:
                        status_val = "completed"
                        progress_val = 100.0
                        if not (require_active_status or is_cancelled_audit or is_completed_audit):
                            audit.result = "completed"
                            if audit.id is not None:
                                completed_audit_ids.append(audit.id)
                    elif is_completed_audit:
                        arr_source = "sonarr" if is_show else "radarr"
                        availability_degraded = (
                            plex_availability_degraded
                            or "availability" in degraded
                            or arr_source in degraded
                            or arr_source in maintenance
                            or "plex" in degraded
                            or "plex" in maintenance
                        )
                        if wl_match and not availability_degraded:
                            status_val = "queued"
                        else:
                            status_val = "completed"
                            progress_val = 100.0
                    else:
                        status_val = "queued"

        if require_active_status and status_val not in {"downloading", "importing", "stuck"}:
            return

        if dedup_key:
            seen_audit_keys.add(dedup_key)
        if title_key:
            processed_titles.add(title_key)
            processed_audit_titles.add(title_key)
        if matched_dl:
            matched_hash = str(matched_dl.get("hash") or "").strip().lower()
            if matched_hash:
                seen_dl_hashes.add(matched_hash)
            matched_dl_name, matched_dl_mt, _ = _download_card_identity(matched_dl)
            matched_dl_norm = _normalize_title(matched_dl_name)
            if matched_dl_norm:
                matched_dl_names.add((_normalize_media_type(matched_dl_mt), matched_dl_norm))
        if ext_id:
            processed_external_ids.add(ext_id)
        if wl_match:
            wl_match_rk = str(wl_match.get("rating_key") or "").strip()
            if wl_match_rk:
                processed_external_ids.add(wl_match_rk)

        req_media_type = audit.media_type or "movie"
        monitored_val = availability.get_monitored(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            season=parsed_season,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        meta = availability.get_metadata(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        effective_thumb = parsed_thumb or meta.get("poster")
        item_in_library = availability.in_library(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        raw_rk = (
            audit.external_id
            if audit.backend == "pulsarr" and audit.external_id
            else (wl_match.get("rating_key") if wl_match else None)
        )
        item_rk = str(raw_rk).strip() if raw_rk is not None else None
        if not item_rk:
            item_rk = None
        held_reason = _resolve_held_reason(
            status_val=status_val,
            in_library=item_in_library,
            has_file=bool(is_available),
            title=audit.title,
            media_type=req_media_type,
            rating_key=item_rk,
            limit_summary=limit_summary,
            pending_index=pending_index,
        )

        items.append(
            {
                "id": str(audit.id),
                "audit_id": audit.id,
                "rating_key": item_rk,
                "title": audit.title,
                "year": parsed_year,
                "media_type": req_media_type,
                "season": parsed_season,
                "episode": parsed_episode,
                "tmdb_id": meta.get("tmdb_id") or parsed_tmdb_id,
                "tvdb_id": meta.get("tvdb_id") or parsed_tvdb_id,
                "poster": meta.get("poster") or parsed_thumb,
                "thumb": effective_thumb,
                "has_file": bool(is_available),
                "in_library": item_in_library,
                "held_reason": held_reason,
                "status": status_val,
                "progress": progress_val,
                "download_speed": speed_val,
                "eta": eta_val,
                "monitored": monitored_val,
                "created_at": ensure_utc(audit.created_at).isoformat(),
                **_stuck_fields(stuck_source, is_admin=is_admin),
            }
        )

    for audit in audit_records:
        await _append_audit_item(audit)

    # On page 1, pin older non-terminal RequestAudit rows that currently have an
    # active, importing, or stuck download or Radarr/Sonarr queue entry so live
    # progress and stuck status stay visible without loading older pages.
    if pinned_older_ids:
        pinned_by_id = await run_db(
            lambda db_session: {
                row.id: row
                for row in db_session.exec(
                    select(RequestAudit).where(col(RequestAudit.id).in_(pinned_older_ids))
                ).all()
            }
        )
        for older_id in pinned_older_ids:
            older_audit = pinned_by_id.get(older_id)
            if older_audit is None:
                continue
            older_norm = _normalize_title(older_audit.title)
            older_mt = _normalize_media_type(older_audit.media_type)
            older_title_key = (older_mt, older_norm) if older_norm else None
            older_ext = str(older_audit.external_id).strip() if older_audit.external_id else ""
            older_key = (older_mt, f"ext:{older_ext}") if older_ext else older_title_key
            if (older_key and older_key in seen_audit_keys) or (
                older_title_key and older_title_key in processed_titles
            ):
                continue
            older_dl = download_index.pop_match(
                older_audit.title, media_type=older_audit.media_type
            )
            older_queue: dict[str, Any] | None = None
            if not older_dl:
                candidate_queue = _match_queue_record(
                    older_audit.title,
                    older_audit.media_type,
                    user_radarr_queue,
                    user_sonarr_queue,
                    queue_index=queue_index,
                )
                if _is_active_queue_record(candidate_queue, media_type=older_audit.media_type):
                    older_queue = candidate_queue
            if older_dl or older_queue:
                await _append_audit_item(
                    older_audit,
                    prematched_dl_override=older_dl,
                    prematched_queue_override=older_queue,
                    require_active_status=True,
                )

    if resolved_pulsarr_uid or completed_audit_ids:
        if resolved_pulsarr_uid:
            user.pulsarr_user_id = resolved_pulsarr_uid

        def _persist_request_updates(db_session: Session) -> None:
            try:
                if resolved_pulsarr_uid:
                    db_user = db_session.get(User, user.id)
                    if db_user is not None:
                        db_user.pulsarr_user_id = resolved_pulsarr_uid
                        db_session.add(db_user)
                if completed_audit_ids:
                    rows_to_complete = db_session.exec(
                        select(RequestAudit).where(col(RequestAudit.id).in_(completed_audit_ids))
                    ).all()
                    for row in rows_to_complete:
                        row.result = "completed"
                        db_session.add(row)
                db_session.commit()
            except Exception as exc:  # noqa: BLE001 - best-effort persistence
                log.warning(
                    "Could not persist request updates for %s: %s",
                    getattr(user, "username", "?"),
                    exc,
                )
                try:
                    db_session.rollback()
                except Exception:  # noqa: BLE001
                    pass

        await run_db(_persist_request_updates)

    if effective_offset == 0:
        # Include all historical audit titles so synthetic page-1 items never
        # duplicate titles that live on older pages.
        processed_titles.update(all_audit_titles)

        # Add active downloads that weren't in audit records (and extra active TV
        # episode downloads for shows whose audit card already consumed one download)
        for dl in download_index.remaining():
            dl_name, dl_media_type, dl_season = _download_card_identity(dl)
            dl_lookup_title = dl.get("base_title") or _strip_episode_suffix(dl_name) or dl_name
            norm = _normalize_title(dl_name)
            norm_lookup = _normalize_title(dl_lookup_title)
            norm_dl_mt = _normalize_media_type(dl_media_type)
            dl_hash = str(dl.get("hash") or "").strip().lower()
            if dl_hash and dl_hash in seen_dl_hashes:
                continue

            title_already_processed = _has_scoped_title(processed_titles, norm_dl_mt, norm)
            lookup_in_audits = _has_scoped_title(
                all_audit_titles, norm_dl_mt, norm_lookup
            ) or _has_scoped_title(processed_audit_titles, norm_dl_mt, norm_lookup)

            is_extra_show_download = False
            if norm_dl_mt == "show" and (title_already_processed or lookup_in_audits):
                has_distinct_episode_title = (
                    bool(norm)
                    and norm != norm_lookup
                    and not title_already_processed
                    and not _has_scoped_title(matched_dl_names, norm_dl_mt, norm)
                )
                has_distinct_hash = bool(dl_hash)
                if has_distinct_episode_title or has_distinct_hash:
                    is_extra_show_download = True

            if (title_already_processed or lookup_in_audits) and not is_extra_show_download:
                continue

            if dl_hash:
                seen_dl_hashes.add(dl_hash)
            if norm:
                processed_titles.add((norm_dl_mt, norm))
            if norm_lookup:
                processed_titles.add((norm_dl_mt, norm_lookup))
            dl_year = dl.get("year")
            dl_tmdb_id = dl.get("tmdb_id")
            dl_tvdb_id = dl.get("tvdb_id")
            dl_wl_match = watchlist_index.find(
                None, dl_lookup_title, media_type=dl_media_type
            )
            dl_rating_key = (
                str(dl_wl_match.get("rating_key") or "").strip() or None
                if dl_wl_match
                else None
            )
            if dl_rating_key:
                processed_external_ids.add(dl_rating_key)

            monitored_val = availability.get_monitored(
                title=dl_lookup_title,
                year=dl_year,
                media_type=dl_media_type,
                season=dl_season,
                tmdb_id=dl_tmdb_id,
                tvdb_id=dl_tvdb_id,
            )
            meta = availability.get_metadata(
                title=dl_lookup_title,
                year=dl_year,
                media_type=dl_media_type,
                tmdb_id=dl_tmdb_id,
                tvdb_id=dl_tvdb_id,
            )

            dl_has_file = (
                False
                if is_live_scope
                else await is_media_available_on_server(
                    title=dl_lookup_title,
                    year=dl_year,
                    media_type=dl_media_type,
                    index=availability,
                    tmdb_id=dl_tmdb_id,
                    tvdb_id=dl_tvdb_id,
                )
            )
            dl_in_library = (
                False
                if is_live_scope
                else availability.in_library(
                    title=dl_lookup_title,
                    year=dl_year,
                    media_type=dl_media_type,
                    tmdb_id=dl_tmdb_id,
                    tvdb_id=dl_tvdb_id,
                )
            )

            items.append(
                {
                    "id": _synthetic_download_id(
                        dl,
                        dl_name=dl_name,
                        dl_media_type=dl_media_type,
                        dl_season=dl_season,
                    ),
                    "audit_id": None,
                    "rating_key": dl_rating_key,
                    "title": dl_name,
                    "year": dl_year,
                    "media_type": dl_media_type,
                    "season": dl_season,
                    "episode": None,
                    "tmdb_id": meta.get("tmdb_id") or dl_tmdb_id,
                    "tvdb_id": meta.get("tvdb_id") or dl_tvdb_id,
                    "poster": meta.get("poster"),
                    "thumb": meta.get("poster"),
                    "has_file": bool(dl_has_file),
                    "in_library": dl_in_library,
                    "held_reason": None,
                    "status": _download_item_status(dl),
                    "progress": float(dl.get("progress", 0.0)),
                    "download_speed": dl.get("download_speed_human"),
                    "eta": dl.get("eta_human"),
                    "monitored": monitored_val,
                    "created_at": _extract_timestamp(dl, "created_at", "added_at", "added", "added_on"),
                    **_stuck_fields(dl, is_admin=is_admin),
                }
            )

        if is_live_scope:
            # Also include user-filtered Radarr/Sonarr queue records not already
            # matched by an audit or qBittorrent download (e.g. watchlist-only
            # items currently importing or stuck in *arr queues). Group by
            # (media_type, normalized_title) and rank with _select_best_queue_match
            # so stuck/active episodes are never shadowed by earlier queued records.
            for q_media_type, q_records in (
                ("movie", user_radarr_queue),
                ("show", user_sonarr_queue),
            ):
                grouped_records: dict[str, list[dict[str, Any]]] = {}
                for q_rec in q_records:
                    q_meta = (
                        (q_rec.get("movie") or {})
                        if q_media_type == "movie"
                        else (q_rec.get("series") or {})
                    )
                    q_title = q_meta.get("title") or q_rec.get("title") or ""
                    q_norm = _normalize_title(q_title)
                    if not q_title or _has_scoped_title(processed_titles, q_media_type, q_norm):
                        continue
                    group_key = q_norm or f"__raw__:{id(q_rec)}"
                    grouped_records.setdefault(group_key, []).append(q_rec)

                for group_records in grouped_records.values():
                    q_rec = _select_best_queue_match(
                        group_records,
                        diagnose_fn=diagnose_arr_record,
                    )
                    if not q_rec:
                        continue
                    if q_media_type == "movie":
                        q_meta = q_rec.get("movie") or {}
                        q_title = q_meta.get("title") or q_rec.get("title") or ""
                        q_tmdb = q_meta.get("tmdbId")
                        q_tvdb = None
                        q_season = None
                    else:
                        q_meta = q_rec.get("series") or {}
                        q_title = q_meta.get("title") or q_rec.get("title") or ""
                        q_tmdb = None
                        q_tvdb = q_meta.get("tvdbId")
                        q_ep = q_rec.get("episode") or {}
                        q_season = q_ep.get("seasonNumber")
                    q_norm = _normalize_title(q_title)
                    q_stuck = _queue_stuck_info(q_rec, media_type=q_media_type)
                    if q_stuck:
                        q_status = "stuck"
                    elif is_arr_record_importing(q_rec):
                        q_status = "importing"
                    elif is_arr_record_downloading(q_rec):
                        q_status = "downloading"
                    else:
                        q_status = "queued"
                    if q_norm:
                        processed_titles.add((q_media_type, q_norm))
                    q_id = q_rec.get("id")
                    q_prefix = "radarr-q" if q_media_type == "movie" else "sonarr-q"
                    items.append(
                        {
                            "id": f"{q_prefix}-{q_id}" if q_id is not None else f"{q_prefix}-{q_norm}",
                            "audit_id": None,
                            "rating_key": None,
                            "title": q_title,
                            "year": q_meta.get("year"),
                            "media_type": q_media_type,
                            "season": q_season,
                            "episode": None,
                            "tmdb_id": q_tmdb,
                            "tvdb_id": q_tvdb,
                            "poster": None,
                            "thumb": None,
                            "has_file": False,
                            "in_library": False,
                            "held_reason": None,
                            "status": q_status,
                            "progress": _progress(q_rec),
                            "download_speed": None,
                            "eta": q_rec.get("timeleft"),
                            "monitored": None,
                            "created_at": _extract_timestamp(q_rec, "added", "created_at"),
                            **_stuck_fields(q_stuck, is_admin=is_admin),
                        }
                    )

        # Add remaining watchlist items not yet captured
        for wl in watchlist_items:
            wl_title = wl.get("title") or ""
            wl_rk = str(wl.get("rating_key") or "").strip()
            wl_type = wl.get("media_type") or "movie"
            norm = _normalize_title(wl_title)
            if _has_scoped_title(processed_titles, wl_type, norm) or (
                wl_rk and (wl_rk in all_audit_external_ids or wl_rk in processed_external_ids)
            ):
                continue
            if norm:
                processed_titles.add((_normalize_media_type(wl_type), norm))

            wl_year = wl.get("year")
            is_wl_available = await is_media_available_on_server(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
                index=availability,
            )
            monitored_val = availability.get_monitored(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
            )
            meta = availability.get_metadata(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
            )
            wl_thumb = wl.get("thumb") or meta.get("poster")
            wl_in_library = availability.in_library(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
            )
            wl_resolution = await resolve_media_completion_and_queue_status(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
                availability=availability,
                on_server=is_wl_available,
                queue_index=queue_index,
                user_radarr_queue=user_radarr_queue,
                user_sonarr_queue=user_sonarr_queue,
                fallback_status="queued",
                completed_status="completed",
            )
            wl_status = wl_resolution["status"]
            wl_stuck_info = wl_resolution["stuck_info"]
            wl_eta = wl_resolution["eta"]
            wl_progress = float(wl_resolution["progress"] or 0.0)
            wl_held_reason = _resolve_held_reason(
                status_val=wl_status,
                in_library=wl_in_library,
                has_file=bool(is_wl_available),
                title=wl_title,
                media_type=wl_type,
                rating_key=wl.get("rating_key"),
                limit_summary=limit_summary,
                pending_index=pending_index,
            )

            items.append(
                {
                    "id": f"wl-{wl.get('rating_key')}",
                    "audit_id": None,
                    "rating_key": wl_rk or None,
                    "title": wl_title,
                    "year": wl_year,
                    "media_type": wl_type,
                    "season": None,
                    "episode": None,
                    "tmdb_id": meta.get("tmdb_id"),
                    "tvdb_id": meta.get("tvdb_id"),
                    "poster": meta.get("poster") or wl.get("thumb"),
                    "thumb": wl_thumb,
                    "has_file": bool(is_wl_available),
                    "in_library": wl_in_library,
                    "held_reason": wl_held_reason,
                    "status": wl_status,
                    "progress": wl_progress,
                    "download_speed": None,
                    "eta": wl_eta,
                    "monitored": monitored_val,
                    "created_at": _extract_timestamp(wl, "created_at", "added_at", "addedAt", "watchlisted_at"),
                    **_stuck_fields(wl_stuck_info, is_admin=is_admin),
                }
            )

    completed_items = (
        []
        if is_live_scope
        else [
            it
            for it in items
            if (it.get("status") == "completed" or it.get("has_file")) and it.get("title")
        ]
    )
    if completed_items and plex.configured and settings.plex_machine_id:
        if is_service_in_maintenance("plex"):
            log.debug("Skipped Plex deep-link resolution for %s (maintenance mode)", user.username)
            record_maintenance(maintenance, "plex")
            for it in items:
                it["plex_url"] = None
        else:
            uncached_completed_titles = list(
                dict.fromkeys(
                    it["title"]
                    for it in completed_items
                    if not _resolve_plex_url.cache_has(
                        it["title"], it.get("year"), it.get("media_type")
                    )
                )
            )
            plex_gate = asyncio.Semaphore(6)
            if uncached_completed_titles:
                await warm_plex_lookups(uncached_completed_titles, gate=plex_gate)

            async def _bounded_resolve_plex_url(
                title: str, year: int | None, media_type: str | None
            ) -> str | None:
                async with plex_gate:
                    try:
                        return await _resolve_plex_url(title, year, media_type)
                    except Exception:  # noqa: BLE001 - best-effort deep link
                        return None

            urls = await asyncio.gather(
                *(
                    _bounded_resolve_plex_url(it["title"], it.get("year"), it.get("media_type"))
                    if (it.get("status") == "completed" or it.get("has_file"))
                    else _none()
                    for it in items
                )
            )
            for it, purl in zip(items, urls, strict=True):
                it["plex_url"] = purl
    else:
        for it in items:
            it["plex_url"] = None

    for it in items:
        enrich_request_item_state(it)

    if is_live_scope:
        return {
            "requests": items,
            "quota": None,
            "has_more": False,
            "degraded": degraded,
            "maintenance": maintenance,
            "scope": "live",
        }

    return {
        "requests": items,
        "quota": limit_summary,
        "has_more": has_more,
        "degraded": degraded,
        "maintenance": maintenance,
    }


_SEARCH_ENRICH_TIMEOUT_S = 3.5
# Shared budget across every enrichment step, so a hung Plex cannot multiply the
# per-call timeout by the candidate count and outlive the client's 15s timeout.
_SEARCH_ENRICH_BUDGET_S = 6.0


def _parse_audit_year(detail: str | None) -> int | None:
    if not detail:
        return None
    try:
        data = json.loads(detail)
        if isinstance(data, dict):
            year = data.get("year")
            if isinstance(year, int):
                return year
            if isinstance(year, str) and year.strip().isdigit():
                return int(year.strip())
            return None
    except Exception:
        if "year:" in detail:
            try:
                return int(detail.split("year:")[1].strip())
            except Exception:
                return None
    return None


def _years_match_or_none(a: int | None, b: int | None) -> bool:
    if a is None or b is None:
        return True
    try:
        return abs(int(a) - int(b)) <= 1
    except (TypeError, ValueError):
        return True


async def _enrich_search_candidates(
    raw_candidates: list[dict[str, Any]],
    *,
    user: User,
    degraded: dict[str, str],
    maintenance: list[str],
    timeout_s: float = _SEARCH_ENRICH_TIMEOUT_S,
) -> list[dict[str, Any]]:
    """Enrich Plex Discover candidates with server availability, audit history, and held state.

    Runs enrichment lookups concurrently with bounded timeouts so slow or offline
    integrations degrade gracefully without failing search.
    """
    candidates = [dict(c) for c in raw_candidates if isinstance(c, dict)]
    if not candidates:
        return candidates

    budget_deadline = time.monotonic() + _SEARCH_ENRICH_BUDGET_S

    def step_timeout() -> float:
        # The small floor lets checks answered from the in-memory index still finish.
        return max(0.05, min(timeout_s, budget_deadline - time.monotonic()))

    existing_pulsarr_uid = (
        str(user.pulsarr_user_id) if getattr(user, "pulsarr_user_id", None) else None
    )

    def _load_user_audits_and_maintenance(
        db_session: Session,
    ) -> list[tuple[str, str, str | None, str, str, str | None]]:
        ensure_maintenance_state_loaded(session=db_session)
        rows = db_session.exec(
            select(
                RequestAudit.title,
                RequestAudit.media_type,
                RequestAudit.external_id,
                RequestAudit.backend,
                RequestAudit.result,
                RequestAudit.detail,
            )
            .where(RequestAudit.user_id == user.id)
            .where(col(RequestAudit.result).notin_(("cancelled", "rejected", "error")))
            .order_by(desc(RequestAudit.created_at), desc(RequestAudit.id))
        ).all()
        return list(rows)

    audit_rows: list[tuple[str, str, str | None, str, str, str | None]] = []
    try:
        audit_rows = await run_db(_load_user_audits_and_maintenance)
    except Exception as exc:
        log.warning("Failed to load user audits for search enrichment: %s", redact_secrets(str(exc)))

    async def _fetch_availability() -> _AvailabilityIndex | None:
        return await asyncio.wait_for(build_availability_index(), timeout=step_timeout())

    async def _fetch_quota() -> dict[str, Any] | None:
        pid = existing_pulsarr_uid
        if not pid:
            pid_outcome = await call_integration(
                "pulsarr",
                lambda: asyncio.wait_for(
                    resolve_pulsarr_user_id(user, raise_on_error=True),
                    timeout=step_timeout(),
                ),
                default=None,
                degraded=degraded,
                maintenance=maintenance,
                logger=log,
                context=f"Pulsarr user id resolution for search ({user.username})",
            )
            pid = pid_outcome.value
        if not pid:
            return None
        summary_outcome = await call_integration(
            "pulsarr",
            lambda: asyncio.wait_for(
                pulsarr.get_user_limit_summary(pid),
                timeout=step_timeout(),
            ),
            default=None,
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context=f"Pulsarr quota fetch for search ({user.username})",
        )
        summary = summary_outcome.value
        if isinstance(summary, dict) and summary.get("degraded"):
            partial_err = sanitize_error_message(
                summary.get("degraded_reason") or "Pulsarr quota data is partially unavailable"
            )
            log.warning("Partial Pulsarr quota failure during search for %s: %s", user.username, partial_err)
            degraded.setdefault("pulsarr", partial_err)
        return summary if isinstance(summary, dict) else None

    tasks: list[Any] = []
    task_keys: list[str] = []

    if radarr.configured or sonarr.configured:
        tasks.append(_fetch_availability())
        task_keys.append("availability")

    if pulsarr.configured:
        tasks.append(_fetch_quota())
        task_keys.append("quota")

    availability: _AvailabilityIndex | None = None
    limit_summary: dict[str, Any] | None = None

    if tasks:
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for key, res in zip(task_keys, results):
            if isinstance(res, ServiceMaintenanceError):
                source = (res.service or key).strip().lower()
                record_maintenance(maintenance, source)
                continue
            if isinstance(res, TimeoutError):
                source = "availability" if key == "availability" else "pulsarr"
                log.warning("Search enrichment %s timed out for %s", key, user.username)
                degraded.setdefault(source, f"{source.title()} lookup timed out")
                continue
            if isinstance(res, Exception):
                source = (
                    res.service
                    if isinstance(res, IntegrationError) and res.service
                    else ("availability" if key == "availability" else "pulsarr")
                )
                sanitized = log_integration_failure(
                    log,
                    f"Search enrichment {key} failed for {user.username}",
                    res,
                    service=source,
                )
                degraded.setdefault(source, sanitized)
                continue
            if key == "availability" and isinstance(res, _AvailabilityIndex):
                availability = res
                for src, err_msg in (res.degraded or {}).items():
                    degraded.setdefault(str(src), sanitize_error_message(err_msg))
                for src in res.maintenance or ():
                    record_maintenance(maintenance, str(src))
            elif key == "quota" and isinstance(res, dict):
                limit_summary = res

    # Warm Plex library lookups for candidates not already confirmed available in *arr
    plex_availability_degraded = False
    if plex.configured:
        if is_service_in_maintenance("plex"):
            record_maintenance(maintenance, "plex")
        else:
            plex_warm_titles: list[str] = []
            for c in candidates:
                c_title = str(c.get("title") or "").strip()
                c_year = c.get("year")
                c_mt = c.get("media_type") or "movie"
                if not c_title:
                    continue
                if availability is not None:
                    is_show = _is_show_media_type(c_mt)
                    if is_show:
                        if availability.is_complete(c_title, c_year, c_mt) or availability.in_library(
                            c_title, c_year, "show"
                        ):
                            continue
                    elif availability.has(c_title, c_year, c_mt):
                        continue
                plex_warm_titles.append(c_title)
            if plex_warm_titles:
                try:
                    await asyncio.wait_for(warm_plex_lookups(plex_warm_titles), timeout=step_timeout())
                except TimeoutError:
                    plex_availability_degraded = True
                    log.warning("Search enrichment Plex warmup timed out for %s", user.username)
                except Exception as exc:
                    plex_availability_degraded = True
                    log_integration_failure(
                        log,
                        f"Search enrichment Plex warmup failed for {user.username}",
                        exc,
                        service="plex",
                    )

    # Index user's non-cancelled RequestAudit history
    audit_by_rk: dict[str, str] = {}
    audit_by_kind_title: dict[tuple[str, str], list[tuple[int | None, str, str | None]]] = {}
    for a_title, a_mt, a_ext_id, a_backend, a_result, a_detail in audit_rows:
        res_norm = (a_result or "").strip().lower()
        a_status = "completed" if res_norm == "completed" else "queued"
        rk = (
            str(a_ext_id).strip()
            if a_backend == "pulsarr" and a_ext_id and str(a_ext_id).strip()
            else None
        )
        if rk and rk not in audit_by_rk:
            audit_by_rk[rk] = a_status
        norm_title = _normalize_title(a_title)
        if norm_title:
            mt_norm = _normalize_media_type(a_mt)
            audit_by_kind_title.setdefault((mt_norm, norm_title), []).append(
                (_parse_audit_year(a_detail), a_status, rk)
            )

    # Index Pulsarr pending_items and watchlist_items
    pending_index = _PendingItemIndex(
        limit_summary.get("pending_items") if isinstance(limit_summary, dict) else None
    )
    wl_by_rk: dict[str, dict[str, Any]] = {}
    wl_by_kind_title: dict[tuple[str, str], list[tuple[int | None, dict[str, Any], str | None]]] = {}
    if isinstance(limit_summary, dict):
        for entry in [
            *(limit_summary.get("pending_items") or ()),
            *(limit_summary.get("watchlist_items") or ()),
        ]:
            if not isinstance(entry, dict):
                continue
            w_rk = str(entry.get("rating_key") or "").strip() or None
            if w_rk and w_rk not in wl_by_rk:
                wl_by_rk[w_rk] = entry
            w_title = str(entry.get("title") or "").strip()
            w_norm = _normalize_title(w_title) if w_title else ""
            if w_norm:
                w_mt = _normalize_media_type(entry.get("media_type"))
                wl_by_kind_title.setdefault((w_mt, w_norm), []).append(
                    (entry.get("year"), entry, w_rk)
                )

    def _find_audit_status(
        rk: str | None, title: str, media_type: str, year: int | None
    ) -> str | None:
        if rk and rk in audit_by_rk:
            return audit_by_rk[rk]
        norm = _normalize_title(title)
        if not norm:
            return None
        bucket = audit_by_kind_title.get((_normalize_media_type(media_type), norm))
        if not bucket:
            return None
        for a_year, a_status, a_rk in bucket:
            if rk and a_rk and rk != a_rk:
                continue
            if _years_match_or_none(year, a_year):
                return a_status
        return None

    def _find_watchlist_entry(
        rk: str | None, title: str, media_type: str, year: int | None
    ) -> dict[str, Any] | None:
        if rk and rk in wl_by_rk:
            return wl_by_rk[rk]
        norm = _normalize_title(title)
        if not norm:
            return None
        bucket = wl_by_kind_title.get((_normalize_media_type(media_type), norm))
        if not bucket:
            return None
        for w_year, entry, w_rk in bucket:
            if rk and w_rk and rk != w_rk:
                continue
            if _years_match_or_none(year, w_year):
                return entry
        return None

    for candidate in candidates:
        c_title = str(candidate.get("title") or "").strip()
        c_year = candidate.get("year")
        c_mt = str(candidate.get("media_type") or "movie")
        c_rk = str(candidate.get("rating_key") or "").strip() or None

        is_complete = False
        if c_title and (availability is not None or (plex.configured and not is_service_in_maintenance("plex"))):
            try:
                with track_plex_availability_degraded() as plex_degraded_flag:
                    is_complete = await asyncio.wait_for(
                        is_media_complete_on_server(
                            title=c_title,
                            year=c_year,
                            media_type=c_mt,
                            index=availability,
                        ),
                        timeout=step_timeout(),
                    )
                if plex_degraded_flag[0]:
                    plex_availability_degraded = True
            except TimeoutError:
                plex_availability_degraded = True
            except Exception:
                plex_availability_degraded = True

        if is_complete:
            candidate["available_on_server"] = True
            candidate["existing_status"] = "completed"
            candidate["held_reason"] = None
            continue

        item_in_library = bool(
            availability is not None
            and c_title
            and availability.in_library(title=c_title, year=c_year, media_type=c_mt)
        )
        wl_entry = _find_watchlist_entry(c_rk, c_title, c_mt, c_year)
        audit_status = _find_audit_status(c_rk, c_title, c_mt, c_year)

        existing_status: str | None = None
        held_reason: str | None = None

        if wl_entry is not None:
            w_status = str(wl_entry.get("status") or "").strip().lower()
            if w_status in {"available", "completed"}:
                existing_status = "completed"
            else:
                explicitly_held = w_status in {"quota_exceeded", "watchlist_cap", "pending_approval", "pending", "held"}
                held_reason = _resolve_held_reason(
                    status_val="queued",
                    in_library=item_in_library,
                    has_file=False,
                    title=c_title,
                    media_type=c_mt,
                    rating_key=c_rk,
                    limit_summary=limit_summary,
                    explicitly_held=explicitly_held,
                    pending_index=pending_index,
                )
                if not held_reason and explicitly_held:
                    held_reason = (
                        "quota_exceeded"
                        if w_status == "quota_exceeded"
                        else ("watchlist_cap" if w_status == "watchlist_cap" else "pending_approval")
                    )
                existing_status = "held" if held_reason else "queued"
        elif audit_status is not None:
            if audit_status == "completed":
                existing_status = "completed"
            else:
                held_reason = _resolve_held_reason(
                    status_val="queued",
                    in_library=item_in_library,
                    has_file=False,
                    title=c_title,
                    media_type=c_mt,
                    rating_key=c_rk,
                    limit_summary=limit_summary,
                    pending_index=pending_index,
                )
                existing_status = "held" if held_reason else "queued"

        candidate["available_on_server"] = False
        candidate["existing_status"] = existing_status
        candidate["held_reason"] = held_reason

    if plex_availability_degraded and "plex" not in maintenance:
        degraded.setdefault("plex", "Plex library availability check unavailable")

    return candidates


@router.post("/search")
async def search_media(
    payload: SearchRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Search Plex Discover for movies and TV shows to request."""
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        return {"candidates": [], "degraded": {}, "maintenance": []}

    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    outcome = await call_integration(
        "plex_discover",
        lambda: plex_discover.search(
            query=payload.query,
            user_token=plex_token,
            media_type=payload.media_type,
            limit=10,
        ),
        default=[],
        degraded=degraded,
        maintenance=maintenance,
        logger=log,
        context="Plex Discover search",
    )
    raw_candidates = outcome.value if isinstance(outcome.value, list) else []
    enriched_candidates = (
        await _enrich_search_candidates(
            raw_candidates,
            user=user,
            degraded=degraded,
            maintenance=maintenance,
        )
        if raw_candidates
        else []
    )
    return {
        "candidates": enriched_candidates,
        "degraded": degraded,
        "maintenance": maintenance,
    }


@router.post("/create")
async def create_request(
    payload: CreateRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Submit a media request by adding it to user's Plex Watchlist and audit trail."""
    if not getattr(user, "can_request", True):
        raise StructuredHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            error_code="requests_disabled",
            detail=(
                "Τα αιτήματα έχουν απενεργοποιηθεί για τον λογαριασμό σου."
                if user.locale == "el"
                else "Request permissions have been disabled for your account."
            ),
        )
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="plex_token_missing",
            detail="Plex auth token is missing or rotated. Please re-login.",
        )

    if not payload.rating_key or not payload.rating_key.strip():
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_rating_key",
            detail="Missing or invalid rating_key",
        )

    try:
        outcome = await submit_watchlist_request(
            user,
            None,
            rating_key=payload.rating_key,
            title=payload.title,
            media_type=payload.media_type,
            plex_token=plex_token,
            year=payload.year,
            thumb=payload.thumb,
            availability_checker=is_media_complete_on_server,
            record_error_audit=False,
            detail_note="Added to Plex Watchlist",
            refresh_audit=True,
        )
    except IntegrationError as exc:
        raise map_integration_error(
            exc,
            fallback_error_code="watchlist_add_failed",
            fallback_detail="Failed to add to Plex watchlist.",
            logger=log,
            log_context=f"Failed to add to Plex watchlist for user {user.username}",
            fallback_log_level=logging.ERROR,
        ) from exc
    except Exception as exc:
        log.error(
            "Failed to add to Plex watchlist for user %s: %s",
            user.username,
            redact_secrets(str(exc)),
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="watchlist_add_failed",
            detail="Failed to add to Plex watchlist.",
        ) from exc

    audit = outcome["audit"]
    is_available = outcome["is_available"]
    limit_summary = outcome["limit_summary"]
    quota_exceeded = outcome["quota_exceeded"]
    initial_status = "completed" if is_available else "queued"
    initial_progress = 100.0 if is_available else 0.0

    limit_message: str | None = None
    if quota_exceeded:
        if user.locale == "el":
            limit_message = (
                "Έχεις φτάσει το όριο αιτημάτων σου. Το αίτημα μπήκε στη Watchlist σου, "
                "αλλά θα ξεκινήσει αφού δεις κάτι από όσα έχεις ήδη ή αφαιρέσεις τίτλους "
                "από τη Watchlist σου (ή όταν ανανεωθεί το όριο)."
            )
        else:
            limit_message = (
                "You have reached your request limit. This item was added to your Plex Watchlist "
                "and will start once you watch your existing watchlisted items or remove items "
                "from your watchlist (or when your limit resets)."
            )

    reason_code = (
        "quota_exceeded"
        if quota_exceeded
        else ("already_available" if is_available else "watchlist_submitted")
    )
    message_key = f"requests.reasons.{reason_code}"

    return {
        "ok": True,
        "status": "ok",
        "reason_code": reason_code,
        "message_key": message_key,
        "message": "Request submitted to Plex Watchlist",
        "request_id": audit.id,
        "request": {
            "id": str(audit.id),
            "audit_id": audit.id,
            "title": audit.title,
            "year": payload.year,
            "media_type": audit.media_type,
            "thumb": payload.thumb,
            "status": initial_status,
            "progress": initial_progress,
            "download_speed": None,
            "eta": None,
            "monitored": None,
            "created_at": ensure_utc(audit.created_at).isoformat(),
        },
        "arr_status": None,
        "quota_exceeded": quota_exceeded,
        "quota": limit_summary,
        "limit_message": limit_message,
    }


def _filter_arr_queue_by_title(
    queue: Sequence[dict[str, Any]],
    *,
    entity_key: str,
    user_tags: set[int],
    is_admin: bool,
    title: str,
) -> list[dict[str, Any]]:
    """Return user-authorized Arr queue records whose entity or record title matches ``title``."""
    matches: list[dict[str, Any]] = []
    for record in queue:
        entity = record.get(entity_key) or {}
        tags = set(entity.get("tags") or [])
        if is_admin or bool(user_tags & tags):
            candidate_title = entity.get("title") or record.get("title") or ""
            if _matches_title(title, candidate_title):
                matches.append(record)
    return matches


def _match_arr_queue_records_by_hash(
    lookup: tuple[set[int], list[dict[str, Any]]] | None,
    *,
    entity_key: str,
    dl_hash: str,
    is_admin: bool,
) -> list[dict[str, Any]]:
    """Return Arr queue records matching ``dl_hash``, raising 403 if owned by another user."""
    if lookup is None:
        return []
    user_tags, queue = lookup
    matched: list[dict[str, Any]] = []
    for record in queue:
        if str(record.get("downloadId", "")).strip().lower() == dl_hash:
            entity = record.get(entity_key) or {}
            tags = set(entity.get("tags") or [])
            if not is_admin and not (user_tags & tags):
                raise StructuredHTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    error_code="cancel_forbidden",
                    detail="You cannot cancel another user's download.",
                )
            if record.get("id") is not None:
                matched.append(record)
    return matched


async def _delete_arr_queue_item(client: Any, queue_id: int, record: dict) -> bool:
    is_stuck = bool(diagnose_arr_record(record))
    if is_stuck:
        try:
            return await client.delete_queue_item(
                queue_id, remove_from_client=True, blocklist=True
            )
        except TypeError:
            return await client.delete_queue_item(queue_id, remove_from_client=True)
    return await client.delete_queue_item(queue_id, remove_from_client=True)


_DEFAULT_DELETE_ARR_QUEUE_ITEM = _delete_arr_queue_item


def _classify_arr_errors(
    service_name: str,
    errors: list[IntegrationError],
    failed_services: list[str],
    maintenance_services: list[str],
) -> None:
    """Record each error as planned maintenance or a real failure for the cancel response."""
    for exc in errors:
        service = (exc.service or service_name).strip().lower() or service_name
        if isinstance(exc, ServiceMaintenanceError):
            record_maintenance(maintenance_services, service)
        else:
            failed_services.append(service)


async def _delete_arr_queue_records(
    client: Any,
    records: list[dict[str, Any]],
    *,
    log_context: str = "",
) -> tuple[list[dict[str, Any]], list[IntegrationError], bool]:
    """Delete Arr queue records in bulk partitioned by blocklist status.

    Returns ``(deleted_records, integration_errors, had_failure)``.
    """
    valid_records = [
        rec for rec in records if isinstance(rec, dict) and rec.get("id") is not None
    ]
    if not valid_records:
        return [], [], False

    # Preserve compatibility when tests monkeypatch `_delete_arr_queue_item` directly
    # or pass a client without `delete_queue_items`.
    if (
        _delete_arr_queue_item is not _DEFAULT_DELETE_ARR_QUEUE_ITEM
        or not hasattr(client, "delete_queue_items")
    ):
        async def _delete_one(rec: dict[str, Any]) -> bool:
            deleted = await _delete_arr_queue_item(client, rec["id"], rec)
            return deleted is not False

        outcome = await run_bounded_batch(valid_records, _delete_one, concurrency=5)
        deleted_records: list[dict[str, Any]] = []
        integration_errors: list[IntegrationError] = []
        had_failure = False
        for entry in outcome.items:
            if entry.ok:
                if entry.value:
                    deleted_records.append(entry.item)
                else:
                    had_failure = True
                    if log_context:
                        log.warning(
                            "%s (queue_id=%s)", log_context, entry.item.get("id")
                        )
            elif entry.error is not None:
                if isinstance(entry.error, IntegrationError):
                    integration_errors.append(entry.error)
                    if log_context:
                        _log_cancel_integration_error(
                            f"{log_context} (queue_id={entry.item.get('id')})",
                            entry.error,
                        )
                else:
                    had_failure = True
                    if log_context:
                        log.warning(
                            "%s (queue_id=%s): %s",
                            log_context,
                            entry.item.get("id"),
                            redact_secrets(str(entry.error)),
                        )
        if outcome.aborted and outcome.aborted_by is not None:
            if isinstance(outcome.aborted_by, IntegrationError):
                integration_errors.append(outcome.aborted_by)
                if log_context:
                    _log_cancel_integration_error(log_context, outcome.aborted_by)
            else:
                had_failure = True
                if log_context:
                    log.warning(
                        "%s: %s",
                        log_context,
                        redact_secrets(str(outcome.aborted_by)),
                    )
        return deleted_records, integration_errors, had_failure

    stuck_records: list[dict[str, Any]] = []
    healthy_records: list[dict[str, Any]] = []
    for rec in valid_records:
        if diagnose_arr_record(rec):
            stuck_records.append(rec)
        else:
            healthy_records.append(rec)

    partitions: list[tuple[bool, list[dict[str, Any]]]] = []
    if stuck_records:
        partitions.append((True, stuck_records))
    if healthy_records:
        partitions.append((False, healthy_records))

    deleted_ids: list[int] = []

    async def _delete_partition(
        blocklist: bool, group: list[dict[str, Any]]
    ) -> bool:
        return await client.delete_queue_items(
            [rec["id"] for rec in group],
            remove_from_client=True,
            blocklist=blocklist,
            deleted_ids=deleted_ids,
        )

    results = await asyncio.gather(
        *(_delete_partition(bl, grp) for bl, grp in partitions),
        return_exceptions=True,
    )

    integration_errors = []
    had_failure = False
    for (blocklist, _group), res in zip(partitions, results, strict=True):
        if isinstance(res, BaseException):
            if isinstance(res, IntegrationError):
                integration_errors.append(res)
                if log_context:
                    _log_cancel_integration_error(
                        f"{log_context} (blocklist={blocklist})", res
                    )
            elif isinstance(res, Exception):
                had_failure = True
                if log_context:
                    log.warning(
                        "%s (blocklist=%s): %s",
                        log_context,
                        blocklist,
                        redact_secrets(str(res)),
                    )
            else:
                raise res
        elif res is False:
            had_failure = True
            if log_context:
                log.warning("%s (blocklist=%s)", log_context, blocklist)

    # A partly failed batch still removed some items; report exactly those.
    removed = set(deleted_ids)
    deleted_records = [rec for rec in valid_records if int(rec["id"]) in removed]
    return deleted_records, integration_errors, had_failure


@router.post("/auto-search")
async def trigger_auto_search(
    payload: AutoSearchRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Trigger auto-search in Radarr/Sonarr for items already in the library."""
    resolved_type = payload.media_type
    if not resolved_type:
        if payload.season is not None or payload.episode is not None:
            resolved_type = "show"
        elif not radarr.configured and sonarr.configured:
            resolved_type = "show"
        else:
            resolved_type = "movie"

    plex_token = decrypt_token(user.plex_token_encrypted)

    try:
        outcome = await dispatch_arr_auto_search(
            user,
            None,
            title=payload.title,
            resolved_type=resolved_type,
            year=payload.year,
            tmdb_id=payload.tmdb_id,
            tvdb_id=payload.tvdb_id,
            season=payload.season,
            episode=payload.episode,
            thumb=payload.thumb,
            rating_key=payload.rating_key,
            request_id=payload.request_id,
            plex_token=plex_token,
            search_now=payload.search_now,
            admin_bypasses_can_request=False,
            enforce_ownership=True,
            sync_watchlist=True,
            short_circuit_not_in_library=True,
            audit_backend=resolved_type,
            record_error_audit=True,
            use_is_complete_for_shows=True,
            include_empty_show_detail_fields=False,
            clear_caches=True,
            catch_commit_errors=True,
        )

        blocked = outcome.get("blocked_reason")
        if blocked == "requests_disabled":
            raise StructuredHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                error_code="requests_disabled",
                detail=(
                    "Τα αιτήματα έχουν απενεργοποιηθεί για τον λογαριασμό σου."
                    if user.locale == "el"
                    else "Request permissions have been disabled for your account."
                ),
            )
        if blocked == "not_configured":
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="search_service_not_configured",
                detail="Media search service is not configured on this server.",
            )
        if blocked == "not_owner_request":
            raise StructuredHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                error_code="not_owner_request",
                detail=(
                    "Αυτός ο τίτλος δεν ανήκει στα αιτήματά σου. Πρόσθεσέ τον μέσω της Plex Watchlist σου."
                    if user.locale == "el"
                    else "This title is not one of your requests. Please request titles via your Plex Watchlist."
                ),
            )
        if blocked == "audit_save_failed":
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="audit_save_failed",
                detail="Auto search failed: database error during request logging",
            ) from outcome.get("error")
        if blocked == "not_in_library":
            blocked_by_limit = outcome["blocked_by_limit"]
            limit_summary = outcome["limit_summary"]
            if blocked_by_limit:
                msg = (
                    "Έχεις φτάσει το όριο αιτημάτων σου. Δες κάποιον από τους τίτλους που έχεις ήδη "
                    "στη Watchlist σου ή αφαίρεσε όσους δεν θέλεις πλέον."
                    if user.locale == "el"
                    else "You have reached your request limit. Please watch your existing watchlisted items "
                         "or remove items from your watchlist to free up space."
                )
                status_str = "quota_exceeded"
            else:
                msg = (
                    "Ο τίτλος δεν υπάρχει ακόμα στη βιβλιοθήκη του server. Τα νέα αιτήματα γίνονται "
                    "μόνο μέσω της Plex Watchlist σου."
                    if user.locale == "el"
                    else "This item is not in the server library yet. New requests must be added via "
                         "your Plex Watchlist."
                )
                status_str = "watchlist_only"

            blocked_reason = "quota_exceeded" if blocked_by_limit else "watchlist_only"
            return {
                "ok": False,
                "status": status_str,
                "reason_code": blocked_reason,
                "error_code": blocked_reason,
                "message_key": f"requests.reasons.{blocked_reason}",
                "blocked_by_limit": blocked_by_limit,
                "quota": limit_summary,
                "created_new": False,
                "command_sent": False,
                "monitored": False,
                "already_existed": False,
                "has_file": False,
                "search_initiated": False,
                "message": msg,
            }

        res = outcome["res"]
        is_ok = outcome["is_ok"]
        has_file = outcome["has_file"]
        already_existed = outcome["already_existed"]
        media_kind = outcome["media_kind"]
        cmd_name = outcome["command_name"]

        created_new = (not already_existed) if is_ok else False
        command_sent = bool(res.get("search_initiated")) if is_ok else False
        reason_code = res.get("reason_code") or (
            ("added_and_searched" if created_new else "search_dispatched")
            if is_ok
            else "auto_search_failed"
        )
        known_reason_keys = {
            "watchlist_submitted",
            "already_available",
            "quota_exceeded",
            "watchlist_only",
            "added_and_searched",
            "added_to_library",
            "search_dispatched",
            "already_in_library",
        }
        if is_ok:
            if reason_code in known_reason_keys:
                message_key = f"requests.reasons.{reason_code}"
            else:
                message_key = (
                    "requests.kickstartCreated" if created_new else "requests.kickstartDispatched"
                )
        else:
            message_key = "requests.errors.auto_search_failed"
        monitored_val = bool(res["monitored"]) if "monitored" in res else is_ok

        is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
        has_warning = bool(res.get("warning") or res.get("warning_code"))
        if has_warning and not is_admin:
            if command_sent:
                message_text = (
                    "Movie auto-search dispatched."
                    if media_kind == "movie"
                    else "Series auto-search dispatched."
                )
            else:
                message_text = (
                    "Movie is already in the library."
                    if media_kind == "movie"
                    else "Series is already in the library."
                )
        else:
            message_text = res.get("message") or (
                "Movie is monitored and auto-search dispatched."
                if media_kind == "movie"
                else "Series is monitored and auto-search dispatched."
            )

        response_payload: dict[str, Any] = {
            # PROJECT.md contract fields
            "status": "success" if is_ok else "error",
            "reason_code": reason_code,
            "error_code": None if is_ok else "auto_search_failed",
            "message_key": message_key,
            "created_new": created_new,
            "command_sent": command_sent,
            "command_name": cmd_name if is_ok else None,
            "monitored": monitored_val,
            # Legacy & frontend compatibility fields
            "ok": is_ok,
            "action": res.get("action") or ("searched_existing" if already_existed else "added_and_searched"),
            "already_existed": already_existed,
            "has_file": has_file,
            "search_initiated": command_sent,
            "message": message_text,
            "item": {
                "title": res.get("title") or payload.title,
                "year": res.get("year") or payload.year,
                "media_type": media_kind,
                "season": payload.season,
                "episode": payload.episode,
            },
        }
        if res.get("warning_code"):
            response_payload["warning_code"] = res["warning_code"]
        if is_admin:
            if res.get("warning"):
                response_payload["warning"] = res["warning"]
            if res.get("diagnostic"):
                response_payload["diagnostic"] = res["diagnostic"]
        return response_payload
    except HTTPException:
        raise
    except NotConfigured as exc:
        log.warning(
            "Auto-search service not configured (%s) for %s: %s",
            getattr(exc, "service", "unknown"),
            payload.title,
            exc,
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="search_service_not_configured",
            detail="Media search service is not configured on this server.",
        ) from exc
    except IntegrationError as exc:
        exc_lower = str(exc).lower()
        if (
            not isinstance(exc, (ServiceMaintenanceError, CircuitBreakerOpenError))
            and "not configured" in exc_lower
        ):
            log.warning("Integration error during auto-search for %s: %s", payload.title, exc)
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="search_service_not_configured",
                detail="Media search service is not configured on this server.",
            ) from exc
        err_code = "title_not_found" if "not found" in exc_lower else "auto_search_failed"
        raise map_integration_error(
            exc,
            fallback_error_code=err_code,
            fallback_detail="Auto search failed.",
            logger=log,
            log_context=f"Integration error during auto-search for {payload.title}",
        ) from exc
    except Exception as exc:
        log.exception(
            "Unexpected error during auto search for %s: %s",
            payload.title,
            redact_secrets(str(exc)),
        )
        if "not configured" in str(exc).lower():
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="search_service_not_configured",
                detail="Media search service is not configured on this server.",
            ) from exc
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="auto_search_failed",
            detail="Auto search failed.",
        ) from exc


def _pick_priority_integration_error(errors: list[IntegrationError]) -> IntegrationError:
    """Select the highest-priority IntegrationError for client reporting.

    Maintenance and open circuit breakers (HTTP 503) take precedence over
    generic upstream failures (HTTP 502).
    """
    for err in errors:
        if isinstance(err, ServiceMaintenanceError):
            return err
    for err in errors:
        if isinstance(err, CircuitBreakerOpenError):
            return err
    return errors[0]


def _log_cancel_integration_error(context: str, exc: IntegrationError) -> None:
    if isinstance(exc, ServiceMaintenanceError):
        log.info("%s (maintenance mode): %s", context, exc)
    elif isinstance(exc, CircuitBreakerOpenError):
        log.info("%s (circuit breaker open): %s", context, exc)
    else:
        log.warning("%s: %s", context, exc)


async def _cleanup_plex_watchlist_for_downloads(
    *,
    plex_token: str | None,
    targets: Sequence[tuple[str, str | None]],
    request_id: str,
    username: str,
    failed_services: list[str],
    maintenance_services: list[str],
) -> None:
    """Remove matching entries from the calling user's Plex Watchlist after download teardown.

    Never raises: records failures in ``failed_services`` and maintenance states in
    ``maintenance_services`` so already-deleted downloads still return a partial/maintenance
    cancel response.
    """
    deduped_targets: list[tuple[str, str | None]] = []
    seen_targets: set[tuple[str, str | None]] = set()
    for raw_title, raw_media_type in targets:
        title = (raw_title or "").strip()
        norm_title = _normalize_title(title)
        if not norm_title:
            continue
        norm_type = _normalize_media_type(raw_media_type)
        key = (norm_title, norm_type)
        if key in seen_targets:
            continue
        seen_targets.add(key)
        deduped_targets.append((title, norm_type))

    if not deduped_targets or not plex_token:
        return

    lookup_context = (
        f"Could not inspect Plex watchlist during cancel for {request_id} (user={username})"
    )
    try:
        wl_items = await plex_discover.get_watchlist(plex_token)
    except NotConfigured:
        return
    except ServiceMaintenanceError as exc:
        _log_cancel_integration_error(lookup_context, exc)
        record_maintenance(maintenance_services, "plex_watchlist")
        return
    except IntegrationError as exc:
        _log_cancel_integration_error(lookup_context, exc)
        failed_services.append("plex_watchlist")
        return
    except Exception as exc:
        log.warning("%s: %s", lookup_context, redact_secrets(str(exc)))
        failed_services.append("plex_watchlist")
        return

    watchlist_index = _WatchlistIndex(wl_items or [])
    rating_keys_to_remove: list[str] = []
    seen_keys: set[str] = set()
    for title, media_type in deduped_targets:
        wl_match = watchlist_index.find(None, title, media_type=media_type)
        if not wl_match:
            continue
        rk = str(wl_match.get("rating_key") or "").strip()
        if rk and rk not in seen_keys:
            seen_keys.add(rk)
            rating_keys_to_remove.append(rk)

    for rk in rating_keys_to_remove:
        remove_context = (
            f"Could not remove {rk} from watchlist during cancel for {request_id} (user={username})"
        )
        try:
            await plex_discover.remove_from_watchlist(rk, plex_token)
        except NotConfigured:
            return
        except ServiceMaintenanceError as exc:
            _log_cancel_integration_error(remove_context, exc)
            record_maintenance(maintenance_services, "plex_watchlist")
        except IntegrationError as exc:
            _log_cancel_integration_error(remove_context, exc)
            failed_services.append("plex_watchlist")
        except Exception as exc:
            log.warning("%s: %s", remove_context, redact_secrets(str(exc)))
            failed_services.append("plex_watchlist")


@router.post("/{request_id}/cancel")
async def cancel_request(
    request_id: str,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Cancel an uncompleted media request.

    - Removes from Plex Watchlist if external_id is present
    - Drops queue records in Radarr / Sonarr and cancels torrent if active
    - Cancels active torrent in qBittorrent where safe
    - Updates audit record result to 'cancelled'
    """
    plex_token = decrypt_token(user.plex_token_encrypted)
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()

    audit_lookup_id: int | None = None
    if request_id.isdigit():
        audit_lookup_id = int(request_id)
    elif request_id.startswith("audit-"):
        num_str = request_id.removeprefix("audit-")
        if num_str.isdigit():
            audit_lookup_id = int(num_str)

    audit_id: int | None = None
    audit_title = ""
    audit_media_type: str | None = None
    audit_result: str | None = None
    audit_external_id: str | None = None
    audit_detail: str | None = None
    if audit_lookup_id is not None:
        def _load_audit(
            session: Session,
        ) -> tuple[int | None, str, str | None, str | None, str | None, str | None]:
            audit = session.get(RequestAudit, audit_lookup_id)
            if audit is not None:
                if audit.user_id != user.id:
                    raise StructuredHTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        error_code="cancel_forbidden",
                        detail="You cannot cancel another user's request.",
                    )
                return (
                    audit.id,
                    audit.title,
                    audit.media_type,
                    audit.result,
                    audit.external_id,
                    audit.detail,
                )
            return None, "", None, None, None, None

        (
            audit_id,
            audit_title,
            audit_media_type,
            audit_result,
            audit_external_id,
            audit_detail,
        ) = await run_db(_load_audit)

    if audit_id is not None:
        audit_result_norm = (audit_result or "").strip().lower()
        is_cancelled_audit = audit_result_norm in {"cancelled", "rejected"}
        is_completed_audit = audit_result_norm == "completed"
        wl_match: dict[str, Any] | None = None
        watchlist_checked = False
        watchlist_lookup_error: ServiceMaintenanceError | CircuitBreakerOpenError | None = None
        if (is_cancelled_audit or is_completed_audit) and plex_token:
            try:
                wl_items = await plex_discover.get_watchlist(plex_token)
                watchlist_checked = True
                wl_match = _WatchlistIndex(wl_items).find(
                    audit_external_id, audit_title, media_type=audit_media_type
                )
            except (ServiceMaintenanceError, CircuitBreakerOpenError) as exc:
                watchlist_lookup_error = exc
            except Exception as exc:
                log.warning(
                    "Could not inspect Plex watchlist during cancel: %s",
                    redact_secrets(str(exc)),
                )

        # Parse optional metadata (season, year, external IDs) from audit.detail
        parsed_year: int | None = None
        parsed_season: int | None = None
        parsed_tmdb_id: int | None = None
        parsed_tvdb_id: int | None = None
        if audit_detail:
            try:
                detail_data = json.loads(audit_detail)
                if isinstance(detail_data, dict):
                    parsed_year = detail_data.get("year")
                    parsed_season = detail_data.get("season")
                    parsed_tmdb_id = detail_data.get("tmdb_id")
                    parsed_tvdb_id = detail_data.get("tvdb_id")
            except (ValueError, TypeError):
                pass

        # Inspect active Radarr / Sonarr queues BEFORE rejecting cancellation
        # so partial TV shows with active downloads can always be cancelled.
        (
            matching_radarr_queue,
            matching_sonarr_queue,
            arr_lookup_failures,
            arr_lookup_maintenance,
        ) = await _find_user_arr_queue_matches(
            username=username,
            is_admin=is_admin,
            title=audit_title,
            media_type=audit_media_type,
        )

        has_active_queue = bool(matching_radarr_queue or matching_sonarr_queue)

        if is_cancelled_audit and not wl_match and not has_active_queue:
            if watchlist_lookup_error is not None:
                raise map_integration_error(
                    watchlist_lookup_error,
                    fallback_error_code="watchlist_remove_failed",
                    fallback_detail="Failed to inspect watchlist.",
                    logger=log,
                    log_context=f"Could not inspect Plex watchlist during cancel for audit {audit_id}",
                ) from watchlist_lookup_error
            return {
                "ok": True,
                "status": "cancelled",
                "message_key": "requests.alreadyCancelled",
                "message": "Already cancelled",
            }

        # Reject only when no active queue download exists and the item/season is complete
        if not has_active_queue:
            is_complete = await is_media_complete_on_server(
                title=audit_title,
                year=parsed_year,
                media_type=audit_media_type,
                season=parsed_season,
                tmdb_id=parsed_tmdb_id,
                tvdb_id=parsed_tvdb_id,
            )
            if is_complete:
                if audit_result_norm != "completed":
                    def _mark_audit_completed(session: Session) -> None:
                        db_audit = session.get(RequestAudit, audit_id)
                        if db_audit is not None:
                            db_audit.result = "completed"
                            session.add(db_audit)
                            session.commit()

                    await run_db(_mark_audit_completed)
                raise StructuredHTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    error_code="request_already_completed",
                    detail="Cannot cancel an already completed request.",
                )
            if is_completed_audit and not wl_match:
                if watchlist_lookup_error is not None:
                    raise map_integration_error(
                        watchlist_lookup_error,
                        fallback_error_code="watchlist_remove_failed",
                        fallback_detail="Failed to inspect watchlist.",
                        logger=log,
                        log_context=(
                            f"Could not inspect Plex watchlist during cancel for audit {audit_id}"
                        ),
                    ) from watchlist_lookup_error
                raise StructuredHTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    error_code="request_already_completed",
                    detail="Cannot cancel an already completed request.",
                )

        # 1. Tear down matching Radarr/Sonarr queue items and any lingering qBittorrent torrents
        teardown = await _teardown_user_downloads(
            user=user,
            title=audit_title,
            media_type=audit_media_type,
            prematched_radarr=matching_radarr_queue,
            prematched_sonarr=matching_sonarr_queue,
            prematched_failures=arr_lookup_failures,
            prematched_maintenance=arr_lookup_maintenance,
        )
        removed_downloads = (
            teardown["removed_arr"] > 0 or teardown["removed_torrents"] > 0
        )
        failed_services = list(teardown["failed_services"])
        maintenance_services = list(teardown["maintenance_services"])

        # 2. Remove from Plex Watchlist if rating_key/external_id is available
        watchlist_rk = (
            str(wl_match.get("rating_key")).strip()
            if wl_match and wl_match.get("rating_key")
            else (str(audit_external_id).strip() if audit_external_id else "")
        )
        should_remove_watchlist = bool(watchlist_rk and plex_token) and (
            not (is_cancelled_audit or is_completed_audit)
            or wl_match is not None
            or not watchlist_checked
        )
        if should_remove_watchlist:
            remove_context = (
                f"Could not remove {watchlist_rk} from watchlist "
                f"during cancel for audit {audit_id}"
            )
            try:
                await plex_discover.remove_from_watchlist(watchlist_rk, plex_token)
            except ServiceMaintenanceError as exc:
                if not removed_downloads:
                    raise map_integration_error(
                        exc,
                        fallback_error_code="watchlist_remove_failed",
                        fallback_detail="Failed to remove from watchlist.",
                        logger=log,
                        log_context=remove_context,
                    ) from exc
                _log_cancel_integration_error(remove_context, exc)
                record_maintenance(maintenance_services, "plex_watchlist")
            except IntegrationError as exc:
                if not removed_downloads:
                    raise map_integration_error(
                        exc,
                        fallback_error_code="watchlist_remove_failed",
                        fallback_detail="Failed to remove from watchlist.",
                        logger=log,
                        log_context=remove_context,
                    ) from exc
                _log_cancel_integration_error(remove_context, exc)
                failed_services.append("plex_watchlist")
            except Exception as exc:
                if not removed_downloads:
                    log.warning(
                        "Could not remove %s from watchlist: %s",
                        watchlist_rk,
                        redact_secrets(str(exc)),
                    )
                    raise StructuredHTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY,
                        error_code="watchlist_remove_failed",
                        detail="Failed to remove from watchlist.",
                    ) from exc
                log.warning(
                    "Could not remove %s from watchlist: %s",
                    watchlist_rk,
                    redact_secrets(str(exc)),
                )
                failed_services.append("plex_watchlist")
            else:
                if watchlist_lookup_error is not None:
                    _log_cancel_integration_error(
                        f"Could not inspect Plex watchlist during cancel for audit {audit_id}",
                        watchlist_lookup_error,
                    )
        elif watchlist_lookup_error is not None:
            _log_cancel_integration_error(
                f"Could not inspect Plex watchlist during cancel for audit {audit_id}",
                watchlist_lookup_error,
            )
            if isinstance(watchlist_lookup_error, ServiceMaintenanceError):
                record_maintenance(maintenance_services, "plex_watchlist")
            else:
                failed_services.append("plex_watchlist")

        def _mark_audit_cancelled(session: Session) -> None:
            db_audit = session.get(RequestAudit, audit_id)
            if db_audit is not None:
                db_audit.result = "cancelled"
                session.add(db_audit)
                session.commit()

        await run_db(_mark_audit_cancelled)

        return _build_cancel_response(
            request_id=str(audit_id),
            failed_services=failed_services,
            maintenance_services=maintenance_services,
        )

    # If the request was a synthetic hashless download item (dl-synth-<digest>)
    if request_id.startswith("dl-synth-"):
        try:
            dl_telemetry = await get_filtered_download_telemetry(
                user, include_queue_records=True
            )
        except IntegrationError as exc:
            raise map_integration_error(
                exc,
                fallback_error_code="download_cancel_failed",
                fallback_detail="Failed to fetch download telemetry.",
                logger=log,
                log_context=f"Failed to fetch download telemetry for {request_id}",
            ) from exc
        except Exception as exc:
            log.warning(
                "Failed to fetch download telemetry for %s: %s",
                request_id,
                redact_secrets(str(exc)),
            )
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="download_cancel_failed",
                detail="Failed to fetch download telemetry.",
            ) from exc

        user_dls = dl_telemetry.get("downloads", [])
        matched_items = [
            dl for dl in user_dls if _synthetic_download_id_for_item(dl) == request_id
        ]
        if not matched_items:
            telemetry_errors = [
                err
                for err in (dl_telemetry.get("_integration_errors") or [])
                if isinstance(err, IntegrationError)
            ]
            if telemetry_errors:
                raise map_integration_error(
                    _pick_priority_integration_error(telemetry_errors),
                    fallback_error_code="download_cancel_failed",
                    fallback_detail="Failed to fetch download telemetry.",
                    logger=log,
                    log_context=f"Download telemetry degraded during cancel for {request_id}",
                )
            if dl_telemetry.get("maintenance"):
                raise map_integration_error(
                    ServiceMaintenanceError("downloads"),
                    fallback_error_code="download_cancel_failed",
                    fallback_detail="Failed to fetch download telemetry.",
                    logger=log,
                    log_context=f"Download telemetry in maintenance during cancel for {request_id}",
                )
            if dl_telemetry.get("degraded"):
                raise StructuredHTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    error_code="download_cancel_failed",
                    detail="Failed to fetch download telemetry.",
                )
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="request_not_found",
                detail="Download not found.",
            )

        cancelled_something = False
        delete_failed = False
        delete_integration_errors: list[IntegrationError] = []
        failed_services: list[str] = []
        maintenance_services: list[str] = []
        titles_to_cancel: list[str] = []
        radarr_synth_records: list[dict[str, Any]] = []
        sonarr_synth_records: list[dict[str, Any]] = []
        record_audit_titles: dict[int, str] = {}

        for dl in matched_items:
            _dl_name, dl_media_type, _dl_season = _download_card_identity(dl)
            media_kind = (dl_media_type or "").strip().lower()
            if media_kind == "movie":
                target_bucket = radarr_synth_records
            elif media_kind in {"show", "series"}:
                target_bucket = sonarr_synth_records
            else:
                continue

            audit_title = (
                dl.get("base_title")
                or dl.get("clean_title")
                or dl.get("title")
                or dl.get("name")
                or ""
            )
            for record in dl.get("_arr_records") or []:
                if not isinstance(record, dict) or record.get("id") is None:
                    continue
                target_bucket.append(record)
                if audit_title:
                    record_audit_titles[id(record)] = audit_title

        synth_delete_tasks: list[tuple[str, Any]] = []
        if radarr_synth_records:
            synth_delete_tasks.append(
                (
                    "radarr",
                    _delete_arr_queue_records(
                        radarr,
                        radarr_synth_records,
                        log_context=f"Failed to cancel movie queue items for {request_id}",
                    ),
                )
            )
        if sonarr_synth_records:
            synth_delete_tasks.append(
                (
                    "sonarr",
                    _delete_arr_queue_records(
                        sonarr,
                        sonarr_synth_records,
                        log_context=f"Failed to cancel show queue items for {request_id}",
                    ),
                )
            )

        if synth_delete_tasks:
            synth_results = await asyncio.gather(*(coro for _, coro in synth_delete_tasks))
            seen_titles: set[str] = set()
            deleted_synth_records: list[tuple[str, dict[str, Any], str]] = []
            for (service_name, _), (del_recs, del_int_errs, del_fail) in zip(
                synth_delete_tasks, synth_results, strict=True
            ):
                delete_integration_errors.extend(del_int_errs)
                _classify_arr_errors(
                    service_name, del_int_errs, failed_services, maintenance_services
                )
                if del_fail:
                    delete_failed = True
                    failed_services.append(service_name)
                for rec in del_recs:
                    cancelled_something = True
                    audit_title = record_audit_titles.get(id(rec), "")
                    deleted_synth_records.append((service_name, rec, audit_title))
                    if audit_title and audit_title not in seen_titles:
                        seen_titles.add(audit_title)
                        titles_to_cancel.append(audit_title)

        if cancelled_something:
            if titles_to_cancel and user.id is not None:
                def _cancel_synth_audits(session: Session) -> None:
                    _cancel_matching_audits(session, user.id, titles_to_cancel)
                    session.commit()

                await run_db(_cancel_synth_audits)

            watchlist_targets: list[tuple[str, str | None]] = []
            if not is_admin:
                for service_name, _rec, audit_title in deleted_synth_records:
                    if audit_title:
                        media_type = "movie" if service_name == "radarr" else "show"
                        watchlist_targets.append((audit_title, media_type))
            else:
                admin_radarr_tags: set[int] = set()
                admin_sonarr_tags: set[int] = set()
                need_radarr_tags = radarr.configured and any(
                    svc == "radarr" for svc, _, _ in deleted_synth_records
                )
                need_sonarr_tags = sonarr.configured and any(
                    svc == "sonarr" for svc, _, _ in deleted_synth_records
                )

                async def _safe_admin_tags(client: Any) -> set[int]:
                    try:
                        return set(await client.get_user_tag_ids(username) or set())
                    except Exception as exc:  # noqa: BLE001
                        log.debug(
                            "Could not resolve admin tags during cancel for %s: %s",
                            request_id,
                            redact_secrets(str(exc)),
                        )
                        return set()

                if need_radarr_tags and need_sonarr_tags:
                    admin_radarr_tags, admin_sonarr_tags = await asyncio.gather(
                        _safe_admin_tags(radarr),
                        _safe_admin_tags(sonarr),
                    )
                elif need_radarr_tags:
                    admin_radarr_tags = await _safe_admin_tags(radarr)
                elif need_sonarr_tags:
                    admin_sonarr_tags = await _safe_admin_tags(sonarr)

                for service_name, rec, audit_title in deleted_synth_records:
                    if not audit_title:
                        continue
                    if service_name == "radarr":
                        rec_tags = set((rec.get("movie") or {}).get("tags") or [])
                        if admin_radarr_tags & rec_tags:
                            watchlist_targets.append((audit_title, "movie"))
                    else:
                        rec_tags = set((rec.get("series") or {}).get("tags") or [])
                        if admin_sonarr_tags & rec_tags:
                            watchlist_targets.append((audit_title, "show"))

            await _cleanup_plex_watchlist_for_downloads(
                plex_token=plex_token,
                targets=watchlist_targets,
                request_id=request_id,
                username=username,
                failed_services=failed_services,
                maintenance_services=maintenance_services,
            )
            return _build_cancel_response(
                request_id=request_id,
                failed_services=failed_services,
                maintenance_services=maintenance_services,
            )

        if delete_integration_errors:
            raise map_integration_error(
                _pick_priority_integration_error(delete_integration_errors),
                fallback_error_code="download_cancel_failed",
                fallback_detail="Failed to delete download from queue.",
                logger=log,
                log_context=f"Failed to cancel synthetic download {request_id}",
            )

        if delete_failed:
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="download_cancel_failed",
                detail="Failed to delete download from queue.",
            )

        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="request_not_found",
            detail="Download not found.",
        )

    # If the request was a direct download item (dl-<hash>)
    if request_id.startswith("dl-"):
        dl_hash = request_id.removeprefix("dl-").strip().lower()
        cancelled_something = False
        delete_failed = False
        upstream_errors: list[IntegrationError] = []
        failed_services: list[str] = []
        maintenance_services: list[str] = []
        titles_to_cancel: list[str] = []
        watchlist_targets: list[tuple[str, str | None]] = []

        # 1 & 2. Check Radarr and Sonarr queues concurrently in one wave
        async def _fetch_arr_for_hash(
            client: Any, service_label: str
        ) -> tuple[set[int], list[dict[str, Any]]] | None:
            if not client.configured:
                return None
            try:
                user_tags, queue = await asyncio.gather(
                    client.get_user_tag_ids(username),
                    client.get_queue(),
                )
                return set(user_tags or set()), list(queue or [])
            except NotConfigured:
                return None
            except IntegrationError as exc:
                upstream_errors.append(exc)
                _log_cancel_integration_error(
                    f"Failed to inspect {service_label} queue for hash {dl_hash}",
                    exc,
                )
                return None
            except Exception as exc:
                nonlocal delete_failed
                delete_failed = True
                log.warning(
                    "Failed to cancel %s queue item for hash %s: %s",
                    service_label,
                    dl_hash,
                    redact_secrets(str(exc)),
                )
                return None

        radarr_lookup, sonarr_lookup = await asyncio.gather(
            _fetch_arr_for_hash(radarr, "Radarr"),
            _fetch_arr_for_hash(sonarr, "Sonarr"),
        )

        # Enforce authorization across all matched records BEFORE any delete executes
        matched_radarr_records = _match_arr_queue_records_by_hash(
            radarr_lookup,
            entity_key="movie",
            dl_hash=dl_hash,
            is_admin=is_admin,
        )
        matched_sonarr_records = _match_arr_queue_records_by_hash(
            sonarr_lookup,
            entity_key="series",
            dl_hash=dl_hash,
            is_admin=is_admin,
        )

        if matched_radarr_records or matched_sonarr_records:
            hash_delete_tasks: list[tuple[str, Any]] = []
            if matched_radarr_records:
                hash_delete_tasks.append(
                    (
                        "radarr",
                        _delete_arr_queue_records(
                            radarr,
                            matched_radarr_records,
                            log_context=f"Failed to delete Radarr queue items for hash {dl_hash}",
                        ),
                    )
                )
            if matched_sonarr_records:
                hash_delete_tasks.append(
                    (
                        "sonarr",
                        _delete_arr_queue_records(
                            sonarr,
                            matched_sonarr_records,
                            log_context=f"Failed to delete Sonarr queue items for hash {dl_hash}",
                        ),
                    )
                )
            hash_delete_results = await asyncio.gather(*(coro for _, coro in hash_delete_tasks))
            hash_delete_int_errors: list[IntegrationError] = []
            hash_delete_failed = False
            radarr_owner_tags = radarr_lookup[0] if radarr_lookup is not None else set()
            sonarr_owner_tags = sonarr_lookup[0] if sonarr_lookup is not None else set()
            for (service_name, _), (del_recs, del_int_errs, del_fail) in zip(
                hash_delete_tasks, hash_delete_results, strict=True
            ):
                hash_delete_int_errors.extend(del_int_errs)
                if del_fail:
                    hash_delete_failed = True
                for rec in del_recs:
                    cancelled_something = True
                    if service_name == "radarr":
                        media_obj = rec.get("movie") or {}
                        media_type = "movie"
                        rec_tags = set(media_obj.get("tags") or [])
                        owned_by_caller = (not is_admin) or bool(radarr_owner_tags & rec_tags)
                    else:
                        media_obj = rec.get("series") or {}
                        media_type = "show"
                        rec_tags = set(media_obj.get("tags") or [])
                        owned_by_caller = (not is_admin) or bool(sonarr_owner_tags & rec_tags)
                    title_val = media_obj.get("title") or rec.get("title") or ""
                    if title_val:
                        titles_to_cancel.append(title_val)
                        if owned_by_caller:
                            watchlist_targets.append((title_val, media_type))
            if hash_delete_int_errors:
                raise map_integration_error(
                    _pick_priority_integration_error(hash_delete_int_errors),
                    fallback_error_code="download_cancel_failed",
                    fallback_detail="Failed to cancel the active download.",
                    logger=log,
                    log_context=f"Failed to delete Arr queue items for hash {dl_hash}",
                )
            if hash_delete_failed:
                raise StructuredHTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    error_code="download_cancel_failed",
                    detail="Failed to cancel the active download.",
                )

        # 3. Direct qBittorrent deletion
        if not cancelled_something and qbittorrent.configured:
            try:
                dl_telemetry = await get_filtered_download_telemetry(user)
                user_dls = dl_telemetry.get("downloads", [])
                matching_dl = next((d for d in user_dls if str(d.get("hash", "")).strip().lower() == dl_hash), None)
                if matching_dl:
                    try:
                        deleted = await qbittorrent.delete_torrent(dl_hash, delete_files=True)
                    except IntegrationError as exc:
                        raise map_integration_error(
                            exc,
                            fallback_error_code="download_cancel_failed",
                            fallback_detail="Failed to cancel the active download.",
                            logger=log,
                            log_context=f"Failed to delete qBittorrent download {dl_hash}",
                        ) from exc
                    if not deleted:
                        raise StructuredHTTPException(
                            status_code=status.HTTP_502_BAD_GATEWAY,
                            error_code="download_cancel_failed",
                            detail="Failed to cancel the active download.",
                        )
                    cancelled_something = True
                    t_name = matching_dl.get("clean_title") or matching_dl.get("name") or ""
                    if t_name:
                        titles_to_cancel.append(t_name)
                    dl_name, dl_media_type, _dl_season = _download_card_identity(matching_dl)
                    dl_lookup_title = (
                        matching_dl.get("base_title") or _strip_episode_suffix(dl_name) or dl_name
                    )
                    if dl_lookup_title:
                        if not is_admin or (not radarr.configured and not sonarr.configured):
                            qb_owned_by_caller = True
                        else:
                            qb_owned_by_caller = False
                            norm_media = _normalize_media_type(dl_media_type)
                            if norm_media in {"movie", None} and radarr_lookup is not None:
                                r_tags, r_q = radarr_lookup
                                for rec in r_q:
                                    movie = rec.get("movie") or {}
                                    rec_title = movie.get("title") or rec.get("title") or ""
                                    if (r_tags & set(movie.get("tags") or [])) and _matches_title(
                                        dl_lookup_title, rec_title
                                    ):
                                        qb_owned_by_caller = True
                                        break
                            if (
                                not qb_owned_by_caller
                                and norm_media in {"show", None}
                                and sonarr_lookup is not None
                            ):
                                s_tags, s_q = sonarr_lookup
                                for rec in s_q:
                                    series = rec.get("series") or {}
                                    rec_title = series.get("title") or rec.get("title") or ""
                                    if (s_tags & set(series.get("tags") or [])) and _matches_title(
                                        dl_lookup_title, rec_title
                                    ):
                                        qb_owned_by_caller = True
                                        break
                        if qb_owned_by_caller:
                            watchlist_targets.append((dl_lookup_title, dl_media_type))
                elif dl_telemetry.get("maintenance"):
                    upstream_errors.append(ServiceMaintenanceError("qbittorrent"))
                else:
                    matching_torrents = await qbittorrent.get_torrents(hashes=[dl_hash])
                    if (
                        not upstream_errors
                        and not dl_telemetry.get("degraded")
                        and any(
                            str(t.get("hash", "")).strip().lower() == dl_hash
                            for t in matching_torrents
                        )
                    ):
                        raise StructuredHTTPException(
                            status_code=status.HTTP_403_FORBIDDEN,
                            error_code="cancel_forbidden",
                            detail="You cannot cancel another user's download.",
                        )
                    if dl_telemetry.get("degraded"):
                        delete_failed = True
            except HTTPException:
                raise
            except IntegrationError as exc:
                upstream_errors.append(exc)
                _log_cancel_integration_error(
                    f"Failed to cancel qBittorrent download {dl_hash}",
                    exc,
                )
            except Exception as exc:
                delete_failed = True
                log.warning(
                    "Failed to cancel qBittorrent download %s: %s",
                    dl_hash,
                    redact_secrets(str(exc)),
                )

        if cancelled_something:
            if titles_to_cancel and user.id is not None:
                def _cancel_dl_audits(session: Session) -> None:
                    _cancel_matching_audits(session, user.id, titles_to_cancel)
                    session.commit()

                await run_db(_cancel_dl_audits)
            await _cleanup_plex_watchlist_for_downloads(
                plex_token=plex_token,
                targets=watchlist_targets,
                request_id=request_id,
                username=username,
                failed_services=failed_services,
                maintenance_services=maintenance_services,
            )
            return _build_cancel_response(
                request_id=request_id,
                failed_services=failed_services,
                maintenance_services=maintenance_services,
            )

        if upstream_errors:
            raise map_integration_error(
                _pick_priority_integration_error(upstream_errors),
                fallback_error_code="download_cancel_failed",
                fallback_detail="Failed to cancel the active download.",
                logger=log,
                log_context=f"Failed to cancel download {dl_hash}",
            )

        if delete_failed:
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="download_cancel_failed",
                detail="Failed to cancel the active download.",
            )

        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="request_not_found",
            detail="Download not found.",
        )

    # If the request was a direct watchlist item (wl-<rating_key>)
    if request_id.startswith("wl-"):
        if not plex_token:
            raise StructuredHTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                error_code="plex_token_missing",
                detail="Plex auth token is missing or rotated. Please re-login.",
            )
        rating_key = request_id.removeprefix("wl-").strip()

        # Fetch matching user audits first so we can fall back to their title/media_type
        # if the watchlist lookup fails or the item is missing from the watchlist snapshot.
        def _load_wl_audits(session: Session) -> tuple[list[int], str, str | None]:
            matching_audits = session.exec(
                select(RequestAudit)
                .where(RequestAudit.user_id == user.id)
                .where(RequestAudit.external_id == rating_key)
                .order_by(desc(col(RequestAudit.created_at)))
            ).all()
            ids = [a.id for a in matching_audits if a.id is not None]
            fb_title = (matching_audits[0].title or "").strip() if matching_audits else ""
            fb_media_type = matching_audits[0].media_type if matching_audits else None
            return ids, fb_title, fb_media_type

        matching_audit_ids, fallback_title, fallback_media_type = await run_db(
            _load_wl_audits
        )

        wl_title = ""
        wl_media_type: str | None = None
        watchlist_lookup_error: Exception | None = None
        try:
            watchlist_items = await plex_discover.get_watchlist(plex_token)
            for wl_item in watchlist_items or []:
                if str(wl_item.get("rating_key") or "").strip() == rating_key:
                    wl_title = str(wl_item.get("title") or "").strip()
                    wl_media_type = wl_item.get("media_type")
                    break
        except Exception as exc:
            watchlist_lookup_error = exc

        if not wl_title and fallback_title:
            wl_title = fallback_title
            wl_media_type = wl_media_type or fallback_media_type

        teardown = await _teardown_user_downloads(
            user=user,
            title=wl_title,
            media_type=wl_media_type,
        )
        removed_downloads = (
            teardown["removed_arr"] > 0 or teardown["removed_torrents"] > 0
        )
        failed_services = list(teardown["failed_services"])
        maintenance_services = list(teardown["maintenance_services"])

        remove_context = (
            f"Failed to remove rating_key={rating_key} from Plex watchlist "
            f"during cancel for user {user.username}"
        )
        try:
            await plex_discover.remove_from_watchlist(rating_key, plex_token)
        except ServiceMaintenanceError as exc:
            if not removed_downloads:
                raise map_integration_error(
                    exc,
                    fallback_error_code="watchlist_remove_failed",
                    fallback_detail="Failed to remove from watchlist.",
                    logger=log,
                    log_context=remove_context,
                    fallback_log_level=logging.ERROR,
                ) from exc
            _log_cancel_integration_error(remove_context, exc)
            record_maintenance(maintenance_services, "plex_watchlist")
        except IntegrationError as exc:
            if not removed_downloads:
                raise map_integration_error(
                    exc,
                    fallback_error_code="watchlist_remove_failed",
                    fallback_detail="Failed to remove from watchlist.",
                    logger=log,
                    log_context=remove_context,
                    fallback_log_level=logging.ERROR,
                ) from exc
            _log_cancel_integration_error(remove_context, exc)
            failed_services.append("plex_watchlist")
        except Exception as exc:
            if not removed_downloads:
                log.error(
                    "Failed to remove rating_key=%s from Plex watchlist during cancel for user %s: %s",
                    rating_key,
                    user.username,
                    redact_secrets(str(exc)),
                )
                raise StructuredHTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    error_code="watchlist_remove_failed",
                    detail="Failed to remove from watchlist.",
                ) from exc
            log.error(
                "Failed to remove rating_key=%s from Plex watchlist during cancel for user %s: %s",
                rating_key,
                user.username,
                redact_secrets(str(exc)),
            )
            failed_services.append("plex_watchlist")

        if watchlist_lookup_error is not None:
            lookup_context = (
                f"Could not inspect Plex watchlist before cancelling "
                f"rating_key={rating_key} for user {user.username}"
            )
            if isinstance(watchlist_lookup_error, IntegrationError):
                _log_cancel_integration_error(lookup_context, watchlist_lookup_error)
            else:
                log.warning(
                    "%s: %s",
                    lookup_context,
                    redact_secrets(str(watchlist_lookup_error)),
                )

        if (
            watchlist_lookup_error is not None
            and not wl_title
            and (radarr.configured or sonarr.configured or qbittorrent.configured)
            and "plex_watchlist" not in failed_services
        ):
            if isinstance(watchlist_lookup_error, ServiceMaintenanceError):
                record_maintenance(maintenance_services, "plex_watchlist")
            else:
                failed_services.append("plex_watchlist")

        # Mark matching user audits cancelled by both external_id and title match
        def _cancel_wl_audits(session: Session) -> None:
            for audit_pk in matching_audit_ids:
                db_audit = session.get(RequestAudit, audit_pk)
                if db_audit is not None:
                    db_audit.result = "cancelled"
                    session.add(db_audit)
            if wl_title:
                _cancel_matching_audits(session, user.id, wl_title)
            session.commit()

        await run_db(_cancel_wl_audits)

        return _build_cancel_response(
            request_id=request_id,
            failed_services=failed_services,
            maintenance_services=maintenance_services,
        )

    # If the request was a synthetic live Radarr/Sonarr queue item (radarr-q-* / sonarr-q-*)
    if request_id.startswith(("radarr-q-", "sonarr-q-")):
        if request_id.startswith("radarr-q-"):
            service_name = "radarr"
            arr_client: Any = radarr
            media_type = "movie"
            media_key = "movie"
            raw_queue_ref = request_id.removeprefix("radarr-q-").strip()
        else:
            service_name = "sonarr"
            arr_client = sonarr
            media_type = "show"
            media_key = "series"
            raw_queue_ref = request_id.removeprefix("sonarr-q-").strip()

        target_queue_id: int | None = int(raw_queue_ref) if raw_queue_ref.isdigit() else None
        target_norm_title = "" if target_queue_id is not None else _normalize_title(raw_queue_ref)
        if target_queue_id is None and not target_norm_title:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="request_not_found",
                detail="Request not found.",
            )

        if not arr_client.configured:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="request_not_found",
                detail="Request not found.",
            )

        if is_service_in_maintenance(service_name):
            exc = ServiceMaintenanceError(service_name)
            raise map_integration_error(
                exc,
                fallback_error_code="download_cancel_failed",
                fallback_detail=f"Failed to inspect {service_name.title()} queue.",
                logger=log,
                log_context=f"Failed to inspect {service_name.title()} queue for {request_id}",
            ) from exc

        try:
            raw_tags, raw_queue = await asyncio.gather(
                arr_client.get_user_tag_ids(username),
                arr_client.get_queue(),
            )
            user_tags = set(raw_tags or set())
            queue_records = list(raw_queue or [])
        except NotConfigured as exc:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="request_not_found",
                detail="Request not found.",
            ) from exc
        except IntegrationError as exc:
            raise map_integration_error(
                exc,
                fallback_error_code="download_cancel_failed",
                fallback_detail=f"Failed to inspect {service_name.title()} queue.",
                logger=log,
                log_context=f"Failed to inspect {service_name.title()} queue for {request_id}",
            ) from exc
        except Exception as exc:
            log.warning(
                "Failed to inspect %s queue for %s: %s",
                service_name.title(),
                request_id,
                redact_secrets(str(exc)),
            )
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="download_cancel_failed",
                detail=f"Failed to inspect {service_name.title()} queue.",
            ) from exc

        authorized_records: list[dict[str, Any]] = []
        for rec in queue_records:
            if not isinstance(rec, dict):
                continue
            media_obj = rec.get(media_key) or {}
            rec_tags = set(media_obj.get("tags") or [])
            if is_admin or bool(user_tags & rec_tags):
                authorized_records.append(rec)

        seed_matches: list[dict[str, Any]] = []
        for rec in authorized_records:
            if target_queue_id is not None:
                rec_id = rec.get("id")
                if rec_id is not None and str(rec_id).strip() == str(target_queue_id):
                    seed_matches.append(rec)
            else:
                media_obj = rec.get(media_key) or {}
                rec_title = media_obj.get("title") or rec.get("title") or ""
                if _normalize_title(rec_title) == target_norm_title:
                    seed_matches.append(rec)

        if not seed_matches:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="request_not_found",
                detail="Request not found.",
            )

        seed_meta = seed_matches[0].get(media_key) or {}
        matched_title = (seed_meta.get("title") or seed_matches[0].get("title") or "").strip()

        matched_records: list[dict[str, Any]] = list(seed_matches)
        seen_record_keys: set[tuple[Any, int]] = {
            (rec.get("id"), id(rec)) for rec in seed_matches
        }
        if matched_title:
            for rec in authorized_records:
                rec_key = (rec.get("id"), id(rec))
                if rec_key in seen_record_keys:
                    continue
                rec_meta = rec.get(media_key) or {}
                candidate_title = (rec_meta.get("title") or rec.get("title") or "").strip()
                if candidate_title and _matches_title(matched_title, candidate_title):
                    seen_record_keys.add(rec_key)
                    matched_records.append(rec)

        failed_services: list[str] = []
        maintenance_services: list[str] = []

        del_recs, del_int_errs, del_fail = await _delete_arr_queue_records(
            arr_client,
            matched_records,
            log_context=f"Failed to delete {service_name.title()} queue items for {request_id}",
        )
        if not del_recs:
            if del_int_errs:
                raise map_integration_error(
                    _pick_priority_integration_error(del_int_errs),
                    fallback_error_code="download_cancel_failed",
                    fallback_detail="Failed to delete download from queue.",
                    logger=log,
                    log_context=f"Failed to cancel {service_name.title()} queue item {request_id}",
                )
            if del_fail:
                raise StructuredHTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    error_code="download_cancel_failed",
                    detail="Failed to delete download from queue.",
                )

        _classify_arr_errors(
            service_name, del_int_errs, failed_services, maintenance_services
        )
        if del_fail:
            failed_services.append(service_name)

        removed_arr_hashes: set[str] = set()
        for rec in del_recs:
            dl_id = str(rec.get("downloadId") or "").strip().lower()
            if dl_id:
                removed_arr_hashes.add(dl_id)

        if matched_title:
            teardown = await _teardown_user_downloads(
                user=user,
                title=matched_title,
                media_type=media_type,
                prematched_radarr=[],
                prematched_sonarr=[],
                prematched_failures=failed_services,
                prematched_maintenance=maintenance_services,
                already_removed_hashes=removed_arr_hashes,
            )
            failed_services = list(teardown["failed_services"])
            maintenance_services = list(teardown["maintenance_services"])

            if user.id is not None:
                def _cancel_arr_q_audits(session: Session) -> None:
                    _cancel_matching_audits(session, user.id, matched_title)
                    session.commit()

                await run_db(_cancel_arr_q_audits)

            owned_by_caller = (not is_admin) or any(
                bool(user_tags & set((rec.get(media_key) or {}).get("tags") or []))
                for rec in matched_records
            )
            if owned_by_caller:
                await _cleanup_plex_watchlist_for_downloads(
                    plex_token=plex_token,
                    targets=[(matched_title, media_type)],
                    request_id=request_id,
                    username=username,
                    failed_services=failed_services,
                    maintenance_services=maintenance_services,
                )

        return _build_cancel_response(
            request_id=request_id,
            failed_services=failed_services,
            maintenance_services=maintenance_services,
        )

    raise StructuredHTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        error_code="request_not_found",
        detail="Request not found.",
    )


async def _find_user_arr_queue_matches(
    *,
    username: str,
    is_admin: bool,
    title: str,
    media_type: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[str], list[str]]:
    """Find user-scoped Radarr and Sonarr queue items matching a title."""
    matching_radarr_queue: list[dict[str, Any]] = []
    matching_sonarr_queue: list[dict[str, Any]] = []
    failed_services: list[str] = []
    maintenance_services: list[str] = []

    cleaned_title = (title or "").strip()
    if not cleaned_title:
        return (
            matching_radarr_queue,
            matching_sonarr_queue,
            failed_services,
            maintenance_services,
        )

    norm_type = (media_type or "").strip().lower() or None

    async def _fetch_arr_unit(client: Any) -> tuple[set[int], list[dict[str, Any]]]:
        user_tags, queue = await asyncio.gather(
            client.get_user_tag_ids(username),
            client.get_queue(),
        )
        return set(user_tags or set()), list(queue or [])

    arr_tasks: list[tuple[str, Any]] = []
    if radarr.configured and norm_type in {"movie", None}:
        if is_service_in_maintenance("radarr"):
            log.debug("Radarr queue inspection skipped (maintenance mode)")
            record_maintenance(maintenance_services, "radarr")
        else:
            arr_tasks.append(("radarr", _fetch_arr_unit(radarr)))
    if sonarr.configured and norm_type in {"show", "series", "tv", None}:
        if is_service_in_maintenance("sonarr"):
            log.debug("Sonarr queue inspection skipped (maintenance mode)")
            record_maintenance(maintenance_services, "sonarr")
        else:
            arr_tasks.append(("sonarr", _fetch_arr_unit(sonarr)))

    if arr_tasks:
        results = await asyncio.gather(
            *(coro for _, coro in arr_tasks), return_exceptions=True
        )
        for (service_name, _), result in zip(arr_tasks, results, strict=True):
            if isinstance(result, BaseException):
                context = f"Could not inspect {service_name.title()} queue"
                if isinstance(result, IntegrationError):
                    _log_cancel_integration_error(context, result)
                    _classify_arr_errors(
                        service_name, [result], failed_services, maintenance_services
                    )
                    continue
                if isinstance(result, Exception):
                    log.warning("%s: %s", context, redact_secrets(str(result)))
                    failed_services.append(service_name)
                    continue
                raise result
            user_tags, queue = result
            entity_key = "movie" if service_name == "radarr" else "series"
            target_queue = (
                matching_radarr_queue if service_name == "radarr" else matching_sonarr_queue
            )
            target_queue.extend(
                _filter_arr_queue_by_title(
                    queue,
                    entity_key=entity_key,
                    user_tags=user_tags,
                    is_admin=is_admin,
                    title=cleaned_title,
                )
            )

    return (
        matching_radarr_queue,
        matching_sonarr_queue,
        failed_services,
        maintenance_services,
    )


async def _teardown_user_downloads(
    *,
    user: User,
    title: str,
    media_type: str | None = None,
    prematched_radarr: list[dict[str, Any]] | None = None,
    prematched_sonarr: list[dict[str, Any]] | None = None,
    prematched_failures: list[str] | None = None,
    prematched_maintenance: list[str] | None = None,
    already_removed_hashes: set[str] | None = None,
) -> dict[str, Any]:
    """Tear down user-scoped Radarr/Sonarr queue items and lingering qBittorrent torrents."""
    cleaned_title = (title or "").strip()
    if not cleaned_title:
        return {
            "removed_arr": 0,
            "removed_torrents": 0,
            "failed_services": list(dict.fromkeys(prematched_failures or [])),
            "maintenance_services": list(dict.fromkeys(prematched_maintenance or [])),
        }

    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()

    if prematched_radarr is None and prematched_sonarr is None:
        (
            matching_radarr_queue,
            matching_sonarr_queue,
            failed_services,
            maintenance_services,
        ) = await _find_user_arr_queue_matches(
            username=username,
            is_admin=is_admin,
            title=cleaned_title,
            media_type=media_type,
        )
    else:
        matching_radarr_queue = list(prematched_radarr or [])
        matching_sonarr_queue = list(prematched_sonarr or [])
        failed_services = list(prematched_failures or [])
        maintenance_services = list(prematched_maintenance or [])

    removed_arr = 0
    removed_torrents = 0
    removed_arr_hashes: set[str] = {
        h.strip().lower() for h in (already_removed_hashes or set()) if h and h.strip()
    }

    arr_delete_tasks: list[tuple[str, Any]] = []
    for service_name, client, records in (
        ("radarr", radarr, matching_radarr_queue),
        ("sonarr", sonarr, matching_sonarr_queue),
    ):
        if not records:
            continue
        if is_service_in_maintenance(service_name):
            log.debug("%s queue deletion skipped (maintenance mode)", service_name.title())
            record_maintenance(maintenance_services, service_name)
            continue
        arr_delete_tasks.append(
            (
                service_name,
                _delete_arr_queue_records(
                    client,
                    records,
                    log_context=(
                        f"{service_name.title()} failed to remove queue items during cancel"
                    ),
                ),
            )
        )

    if arr_delete_tasks:
        arr_results = await asyncio.gather(*(coro for _, coro in arr_delete_tasks))
        for (service_name, _), (del_recs, del_int_errs, del_fail) in zip(
            arr_delete_tasks, arr_results, strict=True
        ):
            for rec in del_recs:
                removed_arr += 1
                dl_id = str(rec.get("downloadId") or "").strip().lower()
                if dl_id:
                    removed_arr_hashes.add(dl_id)
            _classify_arr_errors(
                service_name, del_int_errs, failed_services, maintenance_services
            )
            if del_fail:
                failed_services.append(service_name)

    if qbittorrent.configured:
        cleanup_context = f"Could not clean up qBittorrent downloads for '{cleaned_title}'"
        if is_service_in_maintenance("qbittorrent"):
            log.debug("qBittorrent download cleanup skipped (maintenance mode)")
            record_maintenance(maintenance_services, "qbittorrent")
        else:
            try:
                dl_telemetry = await get_filtered_download_telemetry(user)
                degraded = dl_telemetry.get("degraded") or {}
                is_qb_degraded = isinstance(degraded, dict) and "qbittorrent" in degraded
                if dl_telemetry.get("maintenance"):
                    log.debug(
                        "qBittorrent download cleanup skipped (telemetry in maintenance mode)"
                    )
                    record_maintenance(maintenance_services, "qbittorrent")
                elif not dl_telemetry.get("available", True) or is_qb_degraded:
                    failed_services.append("qbittorrent")
                lingering_hashes: list[str] = []
                seen_hashes: set[str] = set()
                for dl in dl_telemetry.get("downloads", []) or []:
                    dl_hash = str(dl.get("hash") or "").strip().lower()
                    if not dl_hash or dl_hash in removed_arr_hashes or dl_hash in seen_hashes:
                        continue
                    if not _media_types_compatible(media_type, dl.get("media_type")):
                        continue
                    candidates = (
                        dl.get("base_title") or "",
                        dl.get("clean_title") or "",
                        dl.get("title") or "",
                        dl.get("name") or "",
                    )
                    if any(c and _matches_title(cleaned_title, c) for c in candidates):
                        seen_hashes.add(dl_hash)
                        lingering_hashes.append(dl_hash)
                if lingering_hashes:
                    deleted = await qbittorrent.delete_torrents(
                        lingering_hashes, delete_files=True
                    )
                    if deleted is False:
                        log.warning(
                            "qBittorrent failed to delete %d torrent(s) during cancel",
                            len(lingering_hashes),
                        )
                        failed_services.append("qbittorrent")
                    else:
                        removed_torrents += len(lingering_hashes)
            except ServiceMaintenanceError as exc:
                _log_cancel_integration_error(cleanup_context, exc)
                record_maintenance(maintenance_services, exc.service or "qbittorrent")
            except IntegrationError as exc:
                _log_cancel_integration_error(cleanup_context, exc)
                failed_services.append("qbittorrent")
            except Exception as exc:
                log.warning("%s: %s", cleanup_context, redact_secrets(str(exc)))
                failed_services.append("qbittorrent")

    return {
        "removed_arr": removed_arr,
        "removed_torrents": removed_torrents,
        "failed_services": list(dict.fromkeys(failed_services)),
        "maintenance_services": list(dict.fromkeys(maintenance_services)),
    }


def _build_cancel_response(
    *,
    request_id: str,
    failed_services: list[str] | None = None,
    maintenance_services: list[str] | None = None,
) -> dict[str, Any]:
    """Build backward-compatible cancel response with optional partial-failure and maintenance metadata."""
    deduped_failures = list(dict.fromkeys(failed_services or []))
    deduped_maintenance = [
        svc for svc in dict.fromkeys(maintenance_services or []) if svc not in deduped_failures
    ]
    if deduped_failures:
        services_label = ", ".join(deduped_failures)
        watchlist_failed = "plex_watchlist" in deduped_failures
        other_failures = [svc for svc in deduped_failures if svc != "plex_watchlist"]
        watchlist_in_maintenance = "plex_watchlist" in deduped_maintenance
        if watchlist_failed and not other_failures:
            warning_text = (
                f"Active downloads were stopped, but Plex Watchlist cleanup could not be completed "
                f"({services_label})."
            )
            message_text = (
                "Active downloads were stopped, but the item could not be removed from your "
                "Plex Watchlist automatically. Please retry or remove it manually."
            )
        elif watchlist_failed or watchlist_in_maintenance:
            warning_text = (
                f"Cancellation was only partially completed; cleanup could not be completed "
                f"({services_label})."
            )
            message_text = (
                "Cancellation was only partially completed; some cleanup steps could not be "
                "finished automatically. Please retry or check them manually."
            )
        else:
            warning_text = (
                f"Removed from Watchlist, but download cleanup could not be completed "
                f"({services_label})."
            )
            message_text = (
                "Removed from your Watchlist, but the active download could not be stopped "
                "automatically. Please retry or check it manually."
            )
        response: dict[str, Any] = {
            "ok": True,
            "id": request_id,
            "status": "cancelled",
            "partial_failure": True,
            "warning": warning_text,
            "failed_services": deduped_failures,
            "message_key": "requests.cancelPartialWarning",
            "message": message_text,
        }
        if deduped_maintenance:
            response["maintenance_services"] = deduped_maintenance
        return response
    if deduped_maintenance:
        watchlist_in_maintenance = "plex_watchlist" in deduped_maintenance
        other_maintenance = [svc for svc in deduped_maintenance if svc != "plex_watchlist"]
        if watchlist_in_maintenance and not other_maintenance:
            maintenance_message = (
                "Active downloads were stopped. Plex Watchlist cleanup was skipped while "
                "Plex Discover is in maintenance mode."
            )
        elif watchlist_in_maintenance:
            maintenance_message = (
                "Request cancelled. Plex Watchlist and download cleanup were skipped for "
                "services in maintenance mode."
            )
        else:
            maintenance_message = (
                "Request cancelled. Download cleanup was skipped for services in maintenance mode."
            )
        return {
            "ok": True,
            "id": request_id,
            "status": "cancelled",
            "partial_failure": False,
            "warning": None,
            "maintenance_services": deduped_maintenance,
            "message_key": "requests.cancelMaintenanceNote",
            "message": maintenance_message,
        }
    return {
        "ok": True,
        "id": request_id,
        "status": "cancelled",
        "partial_failure": False,
        "warning": None,
        "message_key": "requests.cancelSuccess",
        "message": "Request cancelled.",
    }


def _cancel_matching_audits(
    session: Session,
    user_id: int,
    titles: str | Iterable[str],
) -> None:
    if isinstance(titles, str):
        target_titles = [titles] if titles else []
    else:
        target_titles = [t for t in titles if t]
    if not target_titles:
        return
    audits = session.exec(
        select(RequestAudit).where(
            RequestAudit.user_id == user_id,
            col(RequestAudit.result).notin_(("cancelled", "rejected")),
        )
    ).all()
    for a in audits:
        if any(_matches_title(a.title, target) for target in target_titles):
            a.result = "cancelled"
            session.add(a)


async def _none() -> None:
    return None
