"""Greek subtitles on demand — the manual path.

The /subtitles page lets someone find a title the server has, see which of its
episodes have Greek subtitles, and request the missing ones — for a season or
the whole show — or a new translation of ones that are there but bad. A click
on that page is the human confirmation, the same as a click on the assistant's
card, so these endpoints act directly. The library check, the duplicate guard
and batching live in app/subtitles.py and apply to both paths alike.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlmodel import Session, col, select

from app import subtitles
from app.auth.deps import get_current_user
from app.config import settings
from app.db import get_session, run_db
from app.errors import retry_after_headers
from app.integrations.base import (
    TRANSIENT_SERVICE_ERRORS,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    call_integration,
    log_integration_failure,
    record_maintenance,
    sanitize_error_message,
    scoped_request_deadline,
)
from app.integrations.discord import discord
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.tautulli import tautulli
from app.models import Escalation, SubtitleRequest, User, ensure_utc, utcnow

log = logging.getLogger(__name__)

router = APIRouter(prefix="/subtitles", tags=["subtitles"])

# Rows the page shows at once, and how many in-progress ones a single page load
# may refresh inline. The poller keeps the rest current; this only stops a
# freshly opened page from showing a status that is a poll interval stale.
_PAGE_SIZE = 60
_INLINE_REFRESH = 4
_INLINE_REFRESH_AGE = timedelta(seconds=20)


class SearchBody(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    media_type: Literal["movie", "show"] | None = None


class TargetBody(BaseModel):
    media_type: Literal["movie", "show"]
    title: str = Field(min_length=1, max_length=300)
    year: int | None = None
    tmdb_id: int | None = None
    tvdb_id: int | None = None
    poster: str | None = Field(default=None, max_length=1000)
    # For a show: None = the whole show (request) / a per-season overview (lookup).
    season: int | None = Field(default=None, ge=0)
    seasons: list[int] | None = Field(default=None, max_length=50)
    episodes: list[int] | None = Field(default=None, max_length=100)
    retranslate: bool = False


class EscalateBody(BaseModel):
    message: str = Field(min_length=1, max_length=2000)


def _item(body: TargetBody) -> dict:
    if body.media_type == "movie" and not body.tmdb_id:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "tmdb_id is required for a movie")
    if body.media_type == "show" and not body.tvdb_id:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "tvdb_id is required for a show")
    return body.model_dump(include={"media_type", "title", "year", "tmdb_id", "tvdb_id", "poster"})


_STATUS_FOR_CODE = {
    "not_configured": status.HTTP_503_SERVICE_UNAVAILABLE,
    "unreachable": status.HTTP_503_SERVICE_UNAVAILABLE,
    "maintenance": status.HTTP_503_SERVICE_UNAVAILABLE,
    # Not 404: the app-wide 404 handler flattens every 404 body to "Not found",
    # which would swallow the message the page shows.
    "not_in_library": status.HTTP_422_UNPROCESSABLE_CONTENT,
    "no_episodes": status.HTTP_422_UNPROCESSABLE_CONTENT,
    "nothing_to_do": status.HTTP_422_UNPROCESSABLE_CONTENT,
    "season_required": status.HTTP_400_BAD_REQUEST,
    "single_season_required": status.HTTP_400_BAD_REQUEST,
    "too_many_episodes": status.HTTP_400_BAD_REQUEST,
    "ambiguous": status.HTTP_400_BAD_REQUEST,
    "bad_request": status.HTTP_400_BAD_REQUEST,
    "already_finished": status.HTTP_400_BAD_REQUEST,
}


def _refuse(
    code: str,
    user: User,
    extra: dict | None = None,
    *,
    headers: dict[str, str] | None = None,
) -> HTTPException:
    # Anything unlisted is Omnisub misbehaving (a bad key, a 500), not the caller.
    return HTTPException(
        status_code=_STATUS_FOR_CODE.get(code, status.HTTP_502_BAD_GATEWAY),
        detail={"code": code, "message": subtitles.error_message(code, user.locale, extra)},
        headers=headers,
    )


@contextmanager
def _handle_omnisub_errors(
    action: str,
    user: User,
    *,
    log_failure: bool = True,
) -> Iterator[None]:
    try:
        yield
    except subtitles.SubtitleError as exc:
        raise _refuse(exc.code, user, exc.extra) from exc
    except OmnisubError as exc:
        if exc.code == "maintenance" or isinstance(
            exc, (ServiceMaintenanceError, CircuitBreakerOpenError)
        ):
            log.info("Subtitle %s by %s skipped: %s", action, user.username, exc)
        elif log_failure:
            log.warning("Subtitle %s by %s failed: %s", action, user.username, exc)
        raise _refuse(exc.code, user, exc.extra, headers=retry_after_headers(exc)) from exc
    except ServiceMaintenanceError as exc:
        log.info("Subtitle %s by %s skipped: %s", action, user.username, exc)
        raise _refuse("maintenance", user) from exc
    except CircuitBreakerOpenError as exc:
        log.info("Subtitle %s by %s skipped: %s", action, user.username, exc)
        raise _refuse("unreachable", user, headers=retry_after_headers(exc)) from exc


@router.get("/me")
async def my_subtitle_requests(
    include_details: bool = False,
    read_only: bool = False,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """The caller's requests (a whole-show batch is one item). Opening the page
    is seeing them, so finished ones stop counting towards the tab badge."""
    admin = subtitles.is_admin(user)
    rows = await run_db(
        lambda session: list(
            session.exec(
                select(SubtitleRequest)
                .where(SubtitleRequest.user_id == user.id)
                .order_by(col(SubtitleRequest.created_at).desc(), col(SubtitleRequest.id).desc())
                .limit(_PAGE_SIZE)
            ).all()
        )
    )

    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    retry_after: int | None = None
    if omnisub.configured:
        cutoff = utcnow() - _INLINE_REFRESH_AGE
        # Read-only callers skip the upstream refresh but still see service health.
        stale = [] if read_only else [
            r for r in rows
            if r.status in subtitles.ACTIVE_REQUEST_STATUSES and ensure_utc(r.updated_at) < cutoff
        ][:_INLINE_REFRESH]
        if stale:
            refresh_result = await subtitles.refresh_many_with_status(None, stale)
            refreshed_by_id = {r.id: r for r in refresh_result.rows if r.id is not None}
            rows = [refreshed_by_id.get(r.id, r) for r in rows]
            degraded = refresh_result.degraded
            maintenance = refresh_result.maintenance
            retry_after = refresh_result.retry_after
        else:
            degraded, maintenance, retry_after = subtitles.omnisub_health_snapshot()

    groups = subtitles.group_rows(rows)
    if read_only:
        items = [
            subtitles.public_group_shallow(
                g,
                unseen=any(
                    r.status not in subtitles.ACTIVE_REQUEST_STATUSES
                    and r.status != "cancelled"
                    and r.seen_at is None
                    for r in g
                ),
            )
            for g in groups
        ]
    else:
        items = [
            subtitles.public_group(
                g, admin,
                unseen=any(
                    r.status not in subtitles.ACTIVE_REQUEST_STATUSES
                    and r.status != "cancelled"
                    and r.seen_at is None
                    for r in g
                ),
                include_details=include_details,
            )
            for g in groups
        ]
        await run_db(lambda session: subtitles.mark_seen(session, user))
    payload: dict[str, Any] = {
        "configured": omnisub.configured,
        "language": omnisub.language,
        "requests": items,
        "degraded": degraded,
        "maintenance": maintenance,
    }
    if retry_after is not None:
        payload["retry_after"] = retry_after
    return payload


@router.get("/unseen")
def unseen_subtitle_requests(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, int]:
    """Finished requests not yet looked at — the Subtitles tab badge."""
    return {"unseen": subtitles.unseen_count(session, user)}


# Shared deadline for GET /subtitles/recent spanning Tautulli history fetch and
# parallel Radarr/Sonarr library lookups. Strictly under frontend
# MULTI_STEP_READ_TIMEOUT_MS (25s) with transport headroom.
RECENT_SUBTITLES_DEADLINE_SECONDS = 18.0


@router.get("/recent")
async def recent_watched_for_subtitles(
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Unique recently watched titles for the caller that exist in the library."""
    if not omnisub.configured or not tautulli.configured or not user.tautulli_user_id:
        return {"items": [], "degraded": {}, "maintenance": []}

    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    with scoped_request_deadline(RECENT_SUBTITLES_DEADLINE_SECONDS):
        history_outcome = await call_integration(
            "tautulli",
            lambda: tautulli.get_user_history(user.tautulli_user_id, length=15),
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context="Recent history for subtitles",
        )
        if history_outcome.status != "ok":
            return {"items": [], "degraded": degraded, "maintenance": maintenance}
        history = history_outcome.value

        seen: set[tuple[str, str]] = set()
        queries: list[tuple[str, str, int | None]] = []
        for row in history:
            mtype = "show" if row.get("media_type") == "episode" else (
                "movie" if row.get("media_type") == "movie" else None
            )
            if not mtype:
                continue
            title = (
                (row.get("grandparent_title") if mtype == "show" else row.get("title"))
                or row.get("full_title")
                or ""
            ).strip()
            if not title:
                continue
            norm_key = (mtype, title.lower())
            if norm_key in seen:
                continue
            seen.add(norm_key)
            raw_year = row.get("year")
            try:
                year = int(raw_year) if raw_year else None
            except (TypeError, ValueError):
                year = None
            queries.append((title, mtype, year))
            if len(queries) >= 6:
                break

        if not queries:
            return {"items": [], "degraded": degraded, "maintenance": maintenance}

        results = await asyncio.gather(
            *(
                subtitles.find_library_titles_with_status(q, mtype, year=yr, limit=1)
                for q, mtype, yr in queries
            ),
            return_exceptions=True,
        )
    items: list[dict] = []
    seen_keys: set[str] = set()
    for batch in results:
        if isinstance(batch, ServiceMaintenanceError):
            svc = (batch.service or "library").strip().lower()
            log.debug("Recent subtitles library lookup skipped (%s in maintenance mode)", svc)
            record_maintenance(maintenance, svc)
            continue
        if isinstance(batch, Exception):
            svc = (
                batch.service.strip().lower()
                if isinstance(batch, IntegrationError) and batch.service
                else "library"
            )
            sanitized = log_integration_failure(
                log,
                "Recent subtitles library lookup failed",
                batch,
                service=svc,
            )
            degraded.setdefault(svc, sanitized)
            continue
        for src, err_msg in batch.degraded.items():
            degraded.setdefault(src, err_msg)
        for svc in batch.maintenance:
            record_maintenance(maintenance, svc)
        if batch.items:
            cand = batch.items[0]
            ckey = cand.get("key") or f"{cand.get('media_type')}:{cand.get('title')}"
            if ckey not in seen_keys:
                seen_keys.add(ckey)
                items.append(cand)
    return {"items": items, "degraded": degraded, "maintenance": maintenance}


@router.post("/search")
async def search_library(
    body: SearchBody,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Library titles matching a query — only things the server actually has."""
    if not omnisub.configured:
        return {"candidates": [], "degraded": {}, "maintenance": []}
    result = await subtitles.find_library_titles_with_status(body.query, body.media_type, limit=6)
    return {
        "candidates": result.items,
        "degraded": result.degraded,
        "maintenance": result.maintenance,
    }


@router.post("/lookup")
async def lookup_subtitles(
    body: TargetBody,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Per-episode Greek subtitle state for one title (a season, for shows; no
    season = a per-season overview)."""
    if not omnisub.configured:
        raise _refuse("not_configured", user)
    with _handle_omnisub_errors("lookup", user, log_failure=False):
        result = await subtitles.lookup(_item(body), body.season, body.episodes)
    return subtitles.public_lookup(result, subtitles.is_admin(user))


@router.post("/request")
async def request_subtitles(
    body: TargetBody,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    item = _item(body)
    admin = subtitles.is_admin(user)
    with _handle_omnisub_errors("request", user):
        if item["media_type"] == "show" and (body.season is None or body.seasons):
            rows, responses = await subtitles.submit_show(
                None, user, item, body.retranslate, seasons=body.seasons,
            )
            return {
                "ok": True,
                "duplicate": all(r is None for r in responses),
                "message": subtitles.show_outcome_message(rows, responses, user.locale),
                "request": subtitles.public_group(rows, admin),
            }
        row, response = await subtitles.submit(
            None, user, item, body.season, body.episodes, body.retranslate,
        )

    return {
        "ok": True,
        "duplicate": response is None,
        "message": subtitles.outcome_message(row, response, user.locale),
        "request": subtitles.public(row, admin),
    }


def _load_owned_request(session: Session, request_id: int, user: User) -> SubtitleRequest:
    row = session.get(SubtitleRequest, request_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Subtitle request not found")
    if row.user_id != user.id and not subtitles.is_admin(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not allowed to access this subtitle request")
    return row


@router.get("/{request_id}")
async def get_subtitle_request(
    request_id: int,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Detailed status, per-episode breakdown, error, and recent logs for one request."""
    def _load_batch(session: Session) -> list[SubtitleRequest]:
        row = _load_owned_request(session, request_id, user)
        return subtitles.batch_rows(session, row)

    rows = await run_db(_load_batch)
    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    retry_after: int | None = None
    if omnisub.configured:
        active = [r for r in rows if r.status in subtitles.ACTIVE_REQUEST_STATUSES]
        if active:
            refresh_result = await subtitles.refresh_many_with_status(None, active)
            refreshed_by_id = {r.id: r for r in refresh_result.rows if r.id is not None}
            rows = [refreshed_by_id.get(r.id, r) for r in rows]
            degraded = refresh_result.degraded
            maintenance = refresh_result.maintenance
            retry_after = refresh_result.retry_after
        else:
            degraded, maintenance, retry_after = subtitles.omnisub_health_snapshot()
    payload: dict[str, Any] = {
        "request": subtitles.public_group(rows, subtitles.is_admin(user)),
        "degraded": degraded,
        "maintenance": maintenance,
    }
    if retry_after is not None:
        payload["retry_after"] = retry_after
    return payload


@router.post("/{request_id}/cancel")
async def cancel_subtitle_request(
    request_id: int,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Cancel a pending/active subtitle request (owner or admin)."""
    row = await run_db(lambda session: _load_owned_request(session, request_id, user))
    with _handle_omnisub_errors("cancel", user):
        outcome = await subtitles.cancel_request(None, row, with_outcome=True)

    if isinstance(outcome, subtitles.CancelResult):
        rows = outcome.rows
        payload: dict[str, Any] = {
            "ok": True,
            "request": subtitles.public_group(rows, subtitles.is_admin(user)),
        }
        if outcome.partial:
            payload["partial"] = True
            payload["cancelled_count"] = outcome.cancelled_count
            payload["failed_count"] = outcome.failed_count
            payload["cancelled_seasons"] = outcome.cancelled_seasons
            payload["failed_seasons"] = outcome.failed_seasons
            payload["degraded"] = outcome.degraded
            payload["maintenance"] = outcome.maintenance
            if outcome.retry_after is not None:
                payload["retry_after"] = outcome.retry_after
            payload["message"] = subtitles.partial_cancel_message(outcome, user.locale)
        return payload

    return {
        "ok": True,
        "request": subtitles.public_group(outcome, subtitles.is_admin(user)),
    }


@router.post("/{request_id}/escalate")
async def escalate_subtitle_request(
    request_id: int,
    body: EscalateBody,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Send a user message about a subtitle request to the admin via Discord."""
    def _load_for_escalation(session: Session) -> tuple[SubtitleRequest, list[SubtitleRequest]]:
        loaded_row = _load_owned_request(session, request_id, user)
        return loaded_row, subtitles.batch_rows(session, loaded_row)

    row, rows = await run_db(_load_for_escalation)
    view = subtitles.public_group(rows, admin=True)

    ep_summaries = [
        f"{subtitles.episode_label(e) or e.get('title') or 'Movie'} ({e.get('state')})"
        for e in view["episodes"]
    ]
    if view["media_type"] == "movie":
        scope = "Movie"
    elif view["seasons"]:
        scope = (
            f"Season {view['seasons'][0]}"
            if len(view["seasons"]) == 1
            else f"Seasons {', '.join(str(s) for s in view['seasons'])}"
        )
    elif view["whole_show"]:
        scope = "Whole show"
    elif view["season"] is not None:
        scope = f"Season {view['season']}"
    else:
        scope = "Show"

    subtitle_context = {
        "request_id": row.id,
        "omnisub_id": view["omnisub_id"],
        "omnisub_ids": view["omnisub_ids"],
        "title": view["title"],
        "year": view["year"],
        "media_type": view["media_type"],
        "scope": scope,
        "status": view["status"],
        "episodes": ep_summaries,
        "error": view["error"],
        "logs": view["logs"],
    }
    severity = (
        "problem" if view["status"] in subtitles.ERROR_STATES
        else ("degraded" if view["status"] == "paused" else "ok")
    )

    delivered = False
    if discord.configured:
        try:
            await discord.send_escalation(
                username=user.username,
                summary=body.message.strip(),
                severity=severity,
                subtitle_context=subtitle_context,
            )
            delivered = True
        except TRANSIENT_SERVICE_ERRORS as exc:
            log_integration_failure(
                log,
                "Discord subtitle escalation",
                exc,
                service="discord",
            )
        except IntegrationError as exc:
            log.error(
                "Discord subtitle escalation failed: %s",
                sanitize_error_message(exc),
            )

    escalation = Escalation(
        user_id=user.id or 0,
        conversation_id=None,
        summary=f"[Subtitles: {view['title']}] {body.message.strip()}",
        context_json=json.dumps(subtitle_context, ensure_ascii=False, default=str),
    )
    def _persist_escalation(session: Session) -> int | None:
        session.add(escalation)
        session.commit()
        session.refresh(escalation)
        return escalation.id

    escalation_id = await run_db(_persist_escalation)

    owner = settings.owner_display_name
    el = user.locale == "el"
    if delivered:
        msg = (
            f"✓ Το μήνυμά σου στάλθηκε στον {owner}."
            if el
            else f"✓ Your message was sent to {owner}."
        )
    elif not discord.configured:
        msg = (
            f"✓ Η αναφορά σου καταγράφηκε στο hub και θα τη δει ο {owner}."
            if el
            else f"✓ Your report was saved in the hub and {owner} will see it."
        )
    else:
        msg = (
            f"✓ Η αναφορά σου καταγράφηκε για τον {owner} (η αυτόματη ειδοποίηση δεν έφυγε)."
            if el
            else f"✓ Your report was saved for {owner} (the automatic notification did not go through)."
        )
    return {
        "ok": True,
        "delivered": delivered,
        "escalation_id": escalation_id,
        "message": msg,
    }
