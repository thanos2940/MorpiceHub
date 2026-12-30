"""Tool implementations.

Every handler is given a `ToolContext` built from the session cookie. Nothing
the model emits can change whose data is read — arguments carry titles and
search terms, never identities.

Handlers never raise into the conversation. An unreachable Radarr becomes
`{"error": "..."}` in the tool result, so the agent can say "the download
manager is not responding right now" instead of the whole turn collapsing.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, TypeVar

import httpx
from sqlmodel import Session, col, desc, select

from app import subtitles
from app.agent.confirmation_contract import (
    confirm_error,
    confirm_permanent_error,
    confirm_retryable_error,
    is_admin_ops_error_retryable,
)
from app.agent.log_analysis import extract_relevant_lines
from app.config import settings
from app.errors import extract_degradation_metadata
from app.guides import search_guides as search_guide_docs
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    TRANSIENT_SERVICE_ERRORS,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    is_service_in_maintenance,
    log_integration_failure,
    sanitize_error_message,
)
from app.integrations.downloads import (
    download_monitoring_configured,
    get_filtered_download_telemetry,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import (
    ensure_pulsarr_user_id,
    is_limited_for,
    normalize_watchlist_status,
    pulsarr,
)
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.media_requests import (
    _AvailabilityIndex,
    _DownloadIndex,
    _QueueIndex,
    _matches_title,
    _normalize_title,
    _resolve_plex_url,
    _type_matches,
    build_availability_index,
    dispatch_arr_auto_search,
    fetch_upcoming_and_recent,
    is_library_item_research_allowed,
    is_media_available_on_server,
    remove_watchlist_request,
    resolve_media_completion_and_queue_status,
    submit_watchlist_request,
    warm_plex_lookups,
)
from app.models import (
    Escalation,
    EscalationStatus,
    Message,
    Role,
    SharedMutationAudit,
    SubtitleRequest,
    User,
    ensure_utc,
)
from app.security import decrypt_token
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError

log = logging.getLogger(__name__)
_T = TypeVar("_T")

# Target per-tool LLM JSON payload budget (~1.5 KB) so long conversations with
# `previous_interaction_id` do not accumulate bloated tool outputs while UI
# widgets continue receiving full detail.
MODEL_PAYLOAD_BUDGET_BYTES = 1600


@dataclass
class ToolResult:
    """Structured split between compact model payload, full UI widget, and 1-line digest."""

    model: dict[str, Any]
    widget: dict[str, Any] | None = None
    digest: str = ""

    def to_handler_dict(self) -> dict[str, Any]:
        out = dict(self.model)
        if self.widget is not None:
            out["_widgets"] = [self.widget]
        return out


@dataclass
class ToolContext:
    user: User
    session: Session | None = None
    conversation_id: int | None = None
    pending_user_message: str | None = None
    session_factory: Callable[[], AbstractContextManager[Session]] | None = None

    @property
    def locale(self) -> str:
        return self.user.locale

    def plex_token(self) -> str | None:
        return decrypt_token(self.user.plex_token_encrypted)

    @contextmanager
    def db_session(self) -> Iterator[Session]:
        """Yield a SQLModel Session scoped to a single synchronous DB boundary.

        When `self.session` is provided (e.g. unit tests or non-streaming HTTP
        handlers), reuse it without closing it. Otherwise, open a fresh
        short-lived `Session(engine, expire_on_commit=False)` (or call
        `self.session_factory`) and close it on exit so no pooled SQLite
        connection is held across awaits.
        """
        if self.session is not None:
            yield self.session
            return
        if self.session_factory is not None:
            with self.session_factory() as session:
                yield session
            return
        from app.db import engine

        with Session(engine, expire_on_commit=False) as session:
            yield session

    async def run_db(self, fn: Callable[[Session], _T]) -> _T:
        """Run a synchronous SQLModel callable without blocking the event loop.

        When ``self.session`` is explicitly provided (e.g. unit-test fixtures),
        execute inline so the caller-owned session is never shared across
        threads. Otherwise offload to a worker thread via ``app.db.run_db``,
        respecting ``self.session_factory`` if set.
        """
        if self.session is not None:
            return fn(self.session)
        from app.db import run_db as _run_db

        return await _run_db(fn, session_factory=self.session_factory)


# --------------------------------------------------------------------------
# Shared widget & quota helpers
# --------------------------------------------------------------------------

async def _fetch_limit_summary(ctx: ToolContext) -> dict[str, Any] | None:
    """Resolve the user's Pulsarr id lazily and return their limit summary."""
    if not pulsarr.configured:
        return None
    try:
        if ctx.session is None and ctx.session_factory is not None:
            pid = await ensure_pulsarr_user_id(
                ctx.user,
                None,
                session_factory=ctx.db_session,
            )
        else:
            pid = await ensure_pulsarr_user_id(ctx.user, ctx.session)
    except ServiceMaintenanceError:
        log.info(
            "Pulsarr user resolution skipped for %s: service in maintenance mode",
            ctx.user.username,
        )
        return None
    except CircuitBreakerOpenError as exc:
        log.info(
            "Pulsarr user resolution skipped for %s: circuit breaker open (retry in %ds)",
            ctx.user.username,
            exc.retry_after,
        )
        return None
    except Exception as exc:  # noqa: BLE001 - limits never break core chat
        log.warning("Could not resolve Pulsarr user for %s: %s", ctx.user.username, exc)
        return None
    if not pid:
        return None
    try:
        return await pulsarr.get_user_limit_summary(pid)
    except ServiceMaintenanceError:
        log.info("Pulsarr limit summary skipped for %s: service in maintenance mode", pid)
        return None
    except CircuitBreakerOpenError as exc:
        log.info(
            "Pulsarr limit summary skipped for %s: circuit breaker open (retry in %ds)",
            pid,
            exc.retry_after,
        )
        return None
    except Exception as exc:  # noqa: BLE001
        log.warning("Could not read Pulsarr limit summary for %s: %s", pid, exc)
        return None


_HELD_WATCHLIST_STATUSES = frozenset(
    {"pending_approval", "held", "quota_exceeded", "watchlist_cap"}
)
_ACTIVE_WATCHLIST_TELEMETRY_STATUSES = frozenset({"downloading", "importing", "stuck"})


def _is_removable_completed_item(item: dict[str, Any]) -> bool:
    """Return True only when a watchlist item is fully complete and not actively downloading/stuck."""
    if not item.get("title"):
        return False
    status_val = str(item.get("status") or "").strip().lower()
    if status_val in _ACTIVE_WATCHLIST_TELEMETRY_STATUSES:
        return False
    is_complete = item.get("is_complete")
    if is_complete is not None:
        return bool(is_complete)
    is_show = str(item.get("media_type") or "").strip().lower() in {"show", "series"}
    return bool(item.get("on_server")) and not is_show


async def _enrich_watchlist_items(
    raw_items: list[dict],
    *,
    user: User | None = None,
    telemetry_state: dict[str, Any] | None = None,
) -> list[dict]:
    """Attach library availability (`on_server`), completion (`is_complete`), `plex_url`,
    and optional user-scoped live download telemetry to watchlist items."""
    if not raw_items:
        return []

    async def _load_availability() -> _AvailabilityIndex:
        try:
            return await build_availability_index()
        except Exception as exc:  # noqa: BLE001
            log.debug("Availability index unavailable while enriching watchlist: %s", exc)
            return _AvailabilityIndex()

    async def _load_telemetry() -> dict[str, Any] | None:
        if user is None or not download_monitoring_configured():
            return None
        try:
            return await get_filtered_download_telemetry(
                user,
                include_queue_records=True,
            )
        except ServiceMaintenanceError as exc:
            log.info(
                "Download telemetry skipped while enriching watchlist for %s: %s in maintenance",
                getattr(user, "username", "unknown"),
                exc.service,
            )
            if telemetry_state is not None:
                telemetry_state["unavailable"] = True
                telemetry_state["maintenance"] = True
                telemetry_state["reason"] = sanitize_error_message(exc)
            return None
        except CircuitBreakerOpenError as exc:
            log.info(
                "Download telemetry skipped while enriching watchlist for %s: %s breaker open",
                getattr(user, "username", "unknown"),
                exc.service,
            )
            if telemetry_state is not None:
                telemetry_state["unavailable"] = True
                telemetry_state["reason"] = sanitize_error_message(exc)
                degraded_map = telemetry_state.setdefault("degraded", {})
                degraded_map[str(exc.service or "downloads")] = sanitize_error_message(exc)
            return None
        except Exception as exc:  # noqa: BLE001
            sanitized = sanitize_error_message(exc)
            log.warning(
                "Download telemetry unavailable while enriching watchlist for %s: %s",
                getattr(user, "username", "unknown"),
                sanitized,
            )
            if telemetry_state is not None:
                telemetry_state["unavailable"] = True
                telemetry_state["reason"] = sanitized
                degraded_map = telemetry_state.setdefault("degraded", {})
                src = exc.service if isinstance(exc, IntegrationError) and exc.service else "downloads"
                degraded_map[str(src)] = sanitized
            return None

    index, telemetry = await asyncio.gather(_load_availability(), _load_telemetry())

    active_downloads: list[dict[str, Any]] = []
    user_radarr_queue: list[dict[str, Any]] = []
    user_sonarr_queue: list[dict[str, Any]] = []
    if isinstance(telemetry, dict):
        if isinstance(telemetry.get("degraded"), dict) and telemetry["degraded"]:
            if telemetry_state is not None:
                degraded_map = telemetry_state.setdefault("degraded", {})
                for src, err_msg in telemetry["degraded"].items():
                    degraded_map.setdefault(str(src), sanitize_error_message(err_msg))
        maint_services = _extract_maintenance_services(telemetry)
        if maint_services and telemetry_state is not None:
            existing_maint = telemetry_state.setdefault("maintenance_services", [])
            for svc in maint_services:
                if svc not in existing_maint:
                    existing_maint.append(svc)
            telemetry_state["maintenance"] = True
        if telemetry.get("available") is False:
            if telemetry_state is not None:
                telemetry_state["unavailable"] = True
                if telemetry.get("maintenance"):
                    telemetry_state["maintenance"] = True
                if telemetry.get("reason"):
                    telemetry_state["reason"] = sanitize_error_message(telemetry["reason"])
                elif not telemetry.get("maintenance"):
                    telemetry_state.setdefault("reason", "Download telemetry unavailable")
        else:
            active_downloads = [
                dl for dl in (telemetry.get("downloads") or []) if isinstance(dl, dict)
            ]
            for dl in active_downloads:
                recs = dl.get("_arr_records") or []
                if not recs:
                    continue
                if str(dl.get("media_type") or "").strip().lower() == "movie":
                    user_radarr_queue.extend(r for r in recs if isinstance(r, dict))
                else:
                    user_sonarr_queue.extend(r for r in recs if isinstance(r, dict))

    download_index = _DownloadIndex(active_downloads) if active_downloads else None
    queue_index = (
        _QueueIndex(user_radarr_queue, user_sonarr_queue)
        if (user_radarr_queue or user_sonarr_queue)
        else None
    )

    normalized_items: list[dict[str, Any]] = []
    for raw in raw_items:
        title = str(raw.get("title") or "").strip()
        year = raw.get("year")
        media_type = raw.get("media_type") or "movie"
        if media_type == "series":
            media_type = "show"
        rating_key = str(raw.get("rating_key")) if raw.get("rating_key") else None
        normalized_items.append(
            {
                "title": title,
                "year": year,
                "media_type": media_type,
                "rating_key": rating_key,
                "thumb": raw.get("thumb"),
                "raw_status": raw.get("status"),
                "tmdb_id": raw.get("tmdb_id"),
                "tvdb_id": raw.get("tvdb_id"),
                "season": raw.get("season"),
            }
        )

    resolve_plex_urls = bool(plex.configured and settings.plex_machine_id)
    if plex.configured:
        titles_to_warm = [
            item["title"]
            for item in normalized_items
            if item["title"]
            and (
                resolve_plex_urls
                or not index.has(item["title"], item["year"], item["media_type"])
            )
        ]
        if titles_to_warm:
            try:
                await warm_plex_lookups(titles_to_warm)
            except Exception:  # noqa: BLE001
                pass

    sem = asyncio.Semaphore(6)

    async def _enrich_one(item: dict[str, Any]) -> dict[str, Any]:
        title = item["title"]
        year = item["year"]
        media_type = item["media_type"]
        rating_key = item["rating_key"]
        thumb = item["thumb"]
        raw_status = item["raw_status"]
        tmdb_id = item["tmdb_id"]
        tvdb_id = item["tvdb_id"]
        season = item["season"]

        raw_normalized = normalize_watchlist_status(raw_status)
        is_held = raw_normalized in _HELD_WATCHLIST_STATUSES

        on_server = False
        is_complete = False
        plex_url: str | None = None
        resolution: dict[str, Any] | None = None

        if title:
            async with sem:
                try:
                    on_server = await is_media_available_on_server(
                        title=title,
                        year=year,
                        media_type=media_type,
                        index=index,
                        tmdb_id=tmdb_id,
                        tvdb_id=tvdb_id,
                    )
                except Exception:  # noqa: BLE001
                    on_server = False

                fallback_status = (
                    "queued"
                    if raw_normalized in {"available", "completed"}
                    else raw_normalized
                )
                try:
                    resolution = await resolve_media_completion_and_queue_status(
                        title=title,
                        year=year,
                        media_type=media_type,
                        availability=index,
                        on_server=on_server,
                        season=season,
                        tmdb_id=tmdb_id,
                        tvdb_id=tvdb_id,
                        download_index=download_index,
                        queue_index=queue_index,
                        user_radarr_queue=user_radarr_queue,
                        user_sonarr_queue=user_sonarr_queue,
                        consume_download=False,
                        fallback_status=fallback_status,
                        completed_status="available",
                    )
                    is_complete = bool(resolution["is_complete"])
                except Exception:  # noqa: BLE001
                    is_complete = bool(on_server) and media_type != "show"
                    resolution = None

                if not thumb:
                    meta = index.get_metadata(title, year, media_type)
                    thumb = meta.get("poster")

                if on_server and resolve_plex_urls:
                    try:
                        plex_url = await _resolve_plex_url(title, year, media_type)
                    except Exception:  # noqa: BLE001
                        plex_url = None

        if is_held:
            status_val = raw_normalized
        elif resolution is not None and resolution["matched_live"]:
            status_val = resolution["status"]
        elif raw_normalized == "stuck":
            status_val = "stuck"
        elif is_complete:
            status_val = "available"
        elif on_server and media_type == "show":
            status_val = "queued"
        elif resolution is not None:
            status_val = resolution["status"]
        else:
            status_val = raw_normalized

        enriched_item: dict[str, Any] = {
            "title": title or "Unknown",
            "year": year,
            "media_type": media_type,
            "rating_key": rating_key,
            "status": status_val,
            "thumb": thumb,
            "on_server": bool(on_server),
            "is_complete": bool(is_complete),
            "plex_url": plex_url,
        }

        if resolution is not None and resolution["matched_live"] and not is_held:
            if resolution.get("progress") is not None:
                enriched_item["progress"] = resolution["progress"]
            if resolution.get("download_speed"):
                enriched_item["download_speed"] = resolution["download_speed"]
            if resolution.get("eta"):
                enriched_item["eta"] = resolution["eta"]
            if resolution.get("stuck_reason"):
                enriched_item["stuck_reason"] = resolution["stuck_reason"]
            if resolution.get("stuck_explanation"):
                enriched_item["stuck_explanation"] = resolution["stuck_explanation"]
            if resolution.get("needs_owner"):
                enriched_item["needs_owner"] = True

        return enriched_item

    return list(await asyncio.gather(*(_enrich_one(item) for item in normalized_items)))


_DEFAULT_ENRICH_WATCHLIST_ITEMS = _enrich_watchlist_items


async def _call_enrich_watchlist(
    raw_items: list[dict],
    *,
    user: User | None = None,
    telemetry_state: dict[str, Any] | None = None,
) -> list[dict]:
    """Invoke `_enrich_watchlist_items`, preserving compatibility with 1-arg test stubs."""
    if _enrich_watchlist_items is _DEFAULT_ENRICH_WATCHLIST_ITEMS:
        return await _enrich_watchlist_items(
            raw_items,
            user=user,
            telemetry_state=telemetry_state,
        )
    try:
        return await _enrich_watchlist_items(
            raw_items,
            user=user,
            telemetry_state=telemetry_state,
        )
    except TypeError:
        return await _enrich_watchlist_items(raw_items)


def _build_quota_watchlist_widget(
    limit_summary: dict[str, Any] | None,
    items: list[dict],
    *,
    focus_media_type: str | None = None,
) -> dict[str, Any]:
    summary = limit_summary or {}
    movie_exceeded = bool(summary.get("movie_exceeded"))
    show_exceeded = bool(summary.get("show_exceeded"))
    if focus_media_type == "movie" and movie_exceeded:
        media_type_limited: str | None = "movie"
    elif focus_media_type in {"show", "series"} and show_exceeded:
        media_type_limited = "show"
    elif movie_exceeded:
        media_type_limited = "movie"
    elif show_exceeded:
        media_type_limited = "show"
    else:
        media_type_limited = None

    return {
        "kind": "quota_watchlist",
        "limited": bool(summary.get("any_exceeded")),
        "media_type_limited": media_type_limited,
        "movie_quota": summary.get("movie"),
        "show_quota": summary.get("show"),
        "items": items,
    }


def _strip_none(mapping: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in mapping.items() if v is not None}


def _truncate_text(text: str | None, max_len: int) -> str | None:
    if text is None:
        return None
    cleaned = str(text).strip()
    if not cleaned:
        return None
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max(1, max_len - 1)].rstrip() + "…"


def _compact_quota(limit_summary: dict[str, Any] | None) -> dict[str, Any]:
    if not limit_summary:
        return {"note": "No request limit is set for this user."}
    out: dict[str, Any] = {
        "any_exceeded": bool(limit_summary.get("any_exceeded")),
        "movie_exceeded": bool(limit_summary.get("movie_exceeded")),
        "show_exceeded": bool(limit_summary.get("show_exceeded")),
    }
    for key in ("movie", "show"):
        meter = limit_summary.get(key)
        if isinstance(meter, dict):
            compact_meter = _strip_none(meter)
            if compact_meter:
                out[key] = compact_meter
    for k, v in limit_summary.items():
        if k in {
            "watchlist_items",
            "pending_items",
            "movie",
            "show",
            "any_exceeded",
            "movie_exceeded",
            "show_exceeded",
        }:
            continue
        if v is not None:
            out[k] = v
    return out


def _compact_playback_session(
    session: dict[str, Any],
    *,
    is_admin: bool = False,
) -> dict[str, Any]:
    """Project a normalised Tautulli session to a compact diagnostic summary for the LLM."""
    diag = session.get("diagnosis") or {}
    reasons = [str(r) for r in (diag.get("reasons") or []) if r]
    player = session.get("player") or session.get("product")
    is_transcoding = bool(diag.get("is_transcoding"))

    if is_admin:
        compact: dict[str, Any] = {
            "user": session.get("user"),
            "title": session.get("title"),
            "player": player,
            "state": session.get("state"),
            "location": session.get("location"),
            "bandwidth_kbps": session.get("bandwidth_kbps"),
            "stream_bitrate_kbps": session.get("stream_bitrate_kbps"),
            "source_resolution": session.get("source_resolution"),
            "stream_resolution": session.get("stream_resolution"),
            "video_codec": session.get("video_codec"),
            "audio_codec": session.get("audio_codec"),
            "decision": diag.get("decision"),
            "video_decision": diag.get("video_decision"),
            "audio_decision": diag.get("audio_decision"),
            "subtitle_decision": diag.get("subtitle_decision"),
            "is_transcoding": is_transcoding,
            "hardware_accelerated": diag.get("hardware_accelerated") if is_transcoding else None,
            "throttled": True if diag.get("throttled") else None,
            "transcode_speed": diag.get("transcode_speed"),
            "severity": diag.get("severity"),
        }
        if reasons:
            compact["reasons"] = reasons
        return _strip_none(compact)

    compact_viewer: dict[str, Any] = {
        "title": session.get("title"),
        "player": player,
        "state": session.get("state"),
        "progress_percent": session.get("progress_percent"),
        "source_resolution": session.get("source_resolution"),
        "stream_resolution": session.get("stream_resolution"),
        "decision": diag.get("decision"),
        "is_transcoding": is_transcoding,
        "severity": diag.get("severity"),
        "transcode_speed": diag.get("transcode_speed"),
        "guide_id": _playback_guide_id(session),
    }
    if reasons:
        compact_viewer["reasons"] = reasons
    return _strip_none(compact_viewer)


def _pick_exceeded_meter(
    limit_summary: dict[str, Any] | None,
    media_type: str | None,
) -> dict[str, Any]:
    if not limit_summary:
        return {}
    if media_type == "movie":
        return limit_summary.get("movie") or {}
    if media_type in {"show", "series"}:
        return limit_summary.get("show") or {}
    for key in ("movie", "show"):
        meter = limit_summary.get(key)
        if isinstance(meter, dict) and (meter.get("exceeded") or meter.get("watchlist_cap_exceeded")):
            return meter
    return limit_summary.get("movie") or limit_summary.get("show") or {}


async def _resolve_plex_url_from_hits(
    hits: list[dict],
    title: str,
    year: int | None,
    media_type: str | None,
) -> str | None:
    if not plex.configured or not settings.plex_machine_id or not title:
        return None

    def _pick(pool: list[dict]) -> str | None:
        for h in pool:
            if not _matches_title(title, h.get("title") or ""):
                continue
            if not _type_matches(media_type, h.get("media_type")):
                continue
            if year and h.get("year") and abs(int(h["year"]) - int(year)) > 1:
                continue
            if rk := h.get("rating_key"):
                return plex.build_plex_web_url(str(rk))
        return None

    if url := _pick(hits):
        return url
    try:
        extra = await plex.search(title, limit=5)
    except Exception:  # noqa: BLE001
        return None
    return _pick(extra or [])


def _confirm_note(button_label: str, extra: str = "") -> str:
    base = f"Confirmation card shown; confirm_button_label=«{button_label}»."
    return f"{base} {extra}".strip() if extra else base


def _opt(
    label: str,
    *,
    prompt: str | None = None,
    intent: str = "prompt",
) -> dict[str, str]:
    item: dict[str, str] = {"label": label, "intent": intent}
    if prompt:
        item["prompt"] = prompt
    return item


def _escalate_option(locale: str, prompt: str | None = None) -> dict[str, str]:
    owner = settings.owner_display_name
    if locale == "el":
        return _opt(
            f"Ειδοποίησε τον {owner}",
            prompt=prompt or f"Ειδοποίησε τον {owner} για αυτό το πρόβλημα.",
            intent="escalate",
        )
    return _opt(
        f"Notify {owner}",
        prompt=prompt or f"Notify {owner} about this issue.",
        intent="escalate",
    )


def _solved_option(locale: str) -> dict[str, str]:
    if locale == "el":
        return _opt("Λύθηκε! Ευχαριστώ", prompt="Λύθηκε! Ευχαριστώ.", intent="solved")
    return _opt("Fixed! Thanks", prompt="Fixed! Thanks.", intent="solved")


def _failed_option(locale: str) -> dict[str, str]:
    if locale == "el":
        return _opt("Δεν δούλεψε", prompt="Δεν δούλεψε, το πρόβλημα συνεχίζεται.", intent="failed")
    return _opt("Didn't work", prompt="It didn't work, the problem is still happening.", intent="failed")


def _troubleshoot_options(locale: str, *, escalate_prompt: str | None = None) -> list[dict[str, str]]:
    return [
        _solved_option(locale),
        _failed_option(locale),
        _escalate_option(locale, prompt=escalate_prompt),
    ]


def _playback_guide_id(session: dict) -> str | None:
    diag = session.get("diagnosis") or {}
    reasons = " ".join(str(r) for r in (diag.get("reasons") or [])).lower()
    player_blob = " ".join(
        str(session.get(k) or "") for k in ("player", "product", "platform")
    ).lower()
    if "subtitle" in reasons or "burn" in reasons:
        return "subtitles"
    if any(k in reasons for k in ("quality", "resolution", "transcod", "downscal")):
        return "playback-quality"
    if "web" in reasons or any(
        b in player_blob for b in ("chrome", "safari", "firefox", "edge", "web", "browser")
    ):
        if diag.get("is_transcoding") or diag.get("severity") != "ok" or "web" in reasons:
            return "getting-started"
    return None


def _format_unix_iso(raw: Any) -> str | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        try:
            return datetime.fromtimestamp(float(raw), tz=UTC).isoformat()
        except (OSError, OverflowError, ValueError):
            return None
    text = str(raw).strip()
    if text.isdigit():
        try:
            return datetime.fromtimestamp(float(text), tz=UTC).isoformat()
        except (OSError, OverflowError, ValueError):
            return text
    return text or None


MAINTENANCE_MODEL_NOTE = (
    "This service is temporarily paused for planned maintenance. "
    "Explain this plainly in the user's language and ask them to try again shortly. "
    "Do NOT offer to notify the server owner."
)

# Plain viewer-facing service names (never expose internal service names).
# Tuple: (en_label, el_label, is_plural)
_MAINTENANCE_SERVICE_LABELS: dict[str, tuple[str, str, bool]] = {
    "tautulli": ("The stream monitor", "Η παρακολούθηση αναπαραγωγής", False),
    "plex": ("Plex", "Το Plex", False),
    "plex-discover": ("Plex search", "Η αναζήτηση του Plex", False),
    "radarr": ("The movie manager", "Η διαχείριση ταινιών", False),
    "sonarr": ("The series manager", "Η διαχείριση σειρών", False),
    "pulsarr": ("The request system", "Το σύστημα αιτημάτων", False),
    "qbittorrent": ("The download service", "Η υπηρεσία λήψεων", False),
    "downloads": ("The download services", "Οι υπηρεσίες λήψεων", True),
    "media": ("The media services", "Οι υπηρεσίες πολυμέσων", True),
    "omnisub": ("The subtitle service", "Η υπηρεσία υποτίτλων", False),
    "maintainerr": ("The Leaving Soon service", "Η υπηρεσία «Φεύγουν σύντομα»", False),
    "discord": ("Notifications", "Οι ειδοποιήσεις", True),
}


def format_maintenance_message(service: str, locale: str = "en") -> str:
    """Return a localized, plain-language planned-maintenance message for viewers."""
    key = (service or "").strip().lower()
    if key == "omnisub":
        return subtitles.error_message("maintenance", locale)
    en_label, el_label, is_plural = _MAINTENANCE_SERVICE_LABELS.get(
        key,
        ("This service", "Αυτή η υπηρεσία", False),
    )
    if locale == "el":
        verb = "βρίσκονται" if is_plural else "βρίσκεται"
        return f"{el_label} {verb} προσωρινά σε συντήρηση. Δοκίμασε ξανά σε λίγο."
    verb = "are" if is_plural else "is"
    return f"{en_label} {verb} temporarily in maintenance mode. Please try again shortly."


def build_maintenance_tool_result(service: str, locale: str = "en") -> dict[str, Any]:
    """Structured tool payload for planned maintenance (never attaches escalation chips)."""
    return {
        "maintenance": True,
        "retryable": True,
        "error": format_maintenance_message(service, locale),
        "note": MAINTENANCE_MODEL_NOTE,
    }


CIRCUIT_BREAKER_MODEL_NOTE = (
    "This service is temporarily cooling down after recent failures (circuit breaker open). "
    "Explain this plainly in the user's language and ask them to try again shortly."
)


def format_circuit_breaker_message(
    service: str,
    retry_after: int = 0,
    locale: str = "en",
) -> str:
    """Return a localized, plain-language circuit-breaker cooldown message."""
    key = (service or "").strip().lower()
    retry_s = max(0, int(retry_after))
    en_label, el_label, is_plural = _MAINTENANCE_SERVICE_LABELS.get(
        key,
        ("This service", "Αυτή η υπηρεσία", False),
    )
    if locale == "el":
        verb = "ανταποκρίνονται" if is_plural else "ανταποκρίνεται"
        if retry_s > 0:
            return (
                f"{el_label} δεν {verb} προσωρινά. "
                f"Δοκίμασε ξανά σε {retry_s} δευτερόλεπτα."
            )
        return f"{el_label} δεν {verb} προσωρινά. Δοκίμασε ξανά σε λίγο."
    verb = "are" if is_plural else "is"
    if retry_s > 0:
        return (
            f"{en_label} {verb} temporarily unavailable while cooling down after recent errors. "
            f"Please try again in {retry_s}s."
        )
    return (
        f"{en_label} {verb} temporarily unavailable while cooling down after recent errors. "
        "Please try again shortly."
    )


def build_circuit_breaker_tool_result(
    service: str,
    retry_after: int = 0,
    locale: str = "en",
) -> dict[str, Any]:
    """Structured retryable tool payload when a service's circuit breaker is open."""
    retry_s = max(0, int(retry_after))
    return {
        "circuit_breaker_open": True,
        "retryable": True,
        "retry_after": retry_s,
        "error": format_circuit_breaker_message(service, retry_s, locale),
        "note": CIRCUIT_BREAKER_MODEL_NOTE,
    }


def _unwrap_integration_cause(exc: BaseException) -> BaseException:
    """Unwrap an AdminOpsError to its underlying IntegrationError cause when present."""
    if isinstance(exc, AdminOpsError) and exc.cause is not None:
        return exc.cause
    return exc


def build_integration_tool_error(
    exc: BaseException,
    locale: str = "en",
    *,
    prefix: str | None = None,
) -> dict[str, Any]:
    """Map an AdminOpsError or IntegrationError to a safe, structured tool result."""
    cause = _unwrap_integration_cause(exc)
    if isinstance(cause, ServiceMaintenanceError):
        return build_maintenance_tool_result(cause.service, locale)
    if isinstance(cause, CircuitBreakerOpenError):
        return build_circuit_breaker_tool_result(cause.service, cause.retry_after, locale)
    if isinstance(cause, IntegrationError):
        safe = cause.public_message
    elif isinstance(exc, AdminOpsError):
        safe = exc.public_message
    else:
        safe = "Service request failed"
    return {"error": f"{prefix}: {safe}" if prefix else safe}


def build_integration_exec_error(
    exc: BaseException,
    locale: str = "en",
    *,
    error_code: str | None = None,
) -> dict[str, Any] | None:
    """Map maintenance or open-breaker causes to a retryable confirmation error payload."""
    cause = _unwrap_integration_cause(exc)
    if isinstance(cause, ServiceMaintenanceError):
        out: dict[str, Any] = {
            "ok": False,
            "retryable": True,
            "maintenance": True,
            "message": format_maintenance_message(cause.service, locale),
        }
        if error_code:
            out["error_code"] = error_code
        return out
    if isinstance(cause, CircuitBreakerOpenError):
        retry_s = max(0, int(cause.retry_after))
        out = {
            "ok": False,
            "retryable": True,
            "circuit_breaker_open": True,
            "retry_after": retry_s,
            "message": format_circuit_breaker_message(cause.service, retry_s, locale),
        }
        if error_code:
            out["error_code"] = error_code
        return out
    return None


def _viewer_service_label(
    service: str,
    locale: str = "en",
    *,
    capitalize: bool = False,
) -> str:
    """Return a plain, viewer-safe localized service label from _MAINTENANCE_SERVICE_LABELS."""
    key = (service or "").strip().lower()
    en_label, el_label, _ = _MAINTENANCE_SERVICE_LABELS.get(
        key,
        ("This service", "Αυτή η υπηρεσία", False),
    )
    label = el_label if locale == "el" else en_label
    if capitalize:
        return label
    if key == "plex":
        return "το Plex" if locale == "el" else "Plex"
    return label[0].lower() + label[1:] if label else label


def _is_plural_service_list(services: Sequence[str]) -> bool:
    if len(services) > 1:
        return True
    if len(services) == 1:
        key = (services[0] or "").strip().lower()
        return bool(_MAINTENANCE_SERVICE_LABELS.get(key, ("", "", False))[2])
    return False


def _join_localized_labels(labels: Sequence[str], locale: str = "en") -> str:
    items = [label for label in labels if label]
    if not items:
        return ""
    if len(items) == 1:
        return items[0]
    conj = "και" if locale == "el" else "and"
    if len(items) == 2:
        return f"{items[0]} {conj} {items[1]}"
    return f"{', '.join(items[:-1])} {conj} {items[-1]}"


def _extract_maintenance_services(payload: Mapping[str, Any] | None) -> list[str]:
    if not isinstance(payload, Mapping):
        return []
    raw = payload.get("maintenance_services")
    if not isinstance(raw, (list, tuple, set)):
        return []
    seen: list[str] = []
    for item in raw:
        key = str(item or "").strip().lower()
        if key and key not in seen:
            seen.append(key)
    return seen


def _format_partial_unresponsive_sentence(services: Sequence[str], locale: str = "en") -> str:
    labels = [_viewer_service_label(svc, locale) for svc in services]
    joined = _join_localized_labels(labels, locale)
    if locale == "el":
        verb = "δεν ανταποκρίθηκαν" if _is_plural_service_list(services) else "δεν ανταποκρίθηκε"
        return f"{joined} {verb}."
    return f"{joined} did not respond."


def _partial_degraded_note(services: Sequence[str], locale: str = "en") -> str:
    labels = [_viewer_service_label(svc, locale) for svc in services]
    joined = _join_localized_labels(labels, locale)
    plural = _is_plural_service_list(services)
    if locale == "el":
        verb = "δεν ανταποκρίνονται" if plural else "δεν ανταποκρίνεται"
        return (
            f"Τα στοιχεία λήψεων είναι μερικώς μη διαθέσιμα ({joined} {verb} προσωρινά), "
            "οπότε ορισμένες πληροφορίες ενδέχεται να είναι ελλιπείς."
        )
    verb = "are" if plural else "is"
    return (
        f"Download telemetry is partially degraded ({joined} {verb} unavailable), "
        "so some download details may be incomplete."
    )


def _partial_maintenance_note(labels: list[str], locale: str = "en") -> str:
    joined = ", ".join(labels)
    if locale == "el":
        return (
            f"Προσωρινά σε προγραμματισμένη συντήρηση: {joined}. "
            "Εξήγησε απλά ότι πρόκειται για συντήρηση (όχι βλάβη) και μην προτείνεις ειδοποίηση στον διαχειριστή."
        )
    return (
        f"Temporarily paused for planned maintenance: {joined}. "
        "Note this plainly as planned maintenance (not an outage) and do NOT offer to notify the server owner."
    )


def _partial_circuit_breaker_note(
    labels: list[str],
    retry_after: int = 0,
    locale: str = "en",
) -> str:
    joined = ", ".join(labels)
    retry_s = max(0, int(retry_after))
    if locale == "el":
        retry_hint = (
            f" (δοκίμασε ξανά σε {retry_s} δευτερόλεπτα)"
            if retry_s > 0
            else " (δοκίμασε ξανά σε λίγο)"
        )
        return (
            f"Προσωρινά εκτός λειτουργίας λόγω cooldown: {joined}{retry_hint}. "
            "Εξήγησε απλά ότι η υπηρεσία αναρρώνει προσωρινά και μην προτείνεις ειδοποίηση στον διαχειριστή."
        )
    retry_hint = f" (try again in {retry_s}s)" if retry_s > 0 else " (try again shortly)"
    return (
        f"Temporarily cooling down after recent errors: {joined}{retry_hint}. "
        "Explain this plainly and do NOT offer to notify the server owner."
    )


# --------------------------------------------------------------------------
# Read tools
# --------------------------------------------------------------------------

async def get_my_playback(ctx: ToolContext) -> dict:
    el = ctx.locale == "el"
    if not tautulli.configured:
        return {"error": "Stream monitoring is not configured on this server."}
    if not ctx.user.tautulli_user_id:
        return {
            "sessions": [],
            "note": (
                "This user has no viewing history on the server yet, so their "
                "streams cannot be matched."
            ),
            "_options": [_escalate_option(ctx.locale)],
        }

    try:
        sessions = await tautulli.get_user_sessions(ctx.user.tautulli_user_id)
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("get_my_playback failed: %s", exc)
        return {
            "error": "The stream monitor is not responding right now.",
            "_options": [_escalate_option(ctx.locale)],
        }

    if not sessions:
        return {
            "sessions": [],
            "note": (
                "Nothing is playing for this user right now. If they are reporting "
                "a problem, try get_my_playback_history or ask them to start playing something."
            ),
            "_options": [
                _opt(
                    "Ιστορικό προβολών" if el else "Recent playback history",
                    prompt=(
                        "Δες το πρόσφατο ιστορικό προβολών μου."
                        if el
                        else "Check my recent playback history."
                    ),
                    intent="prompt",
                )
            ],
        }
    widgets = []
    needs_troubleshoot = False
    for s in sessions:
        diag = s.get("diagnosis") or {}
        severity = diag.get("severity")
        if severity not in {"ok", "degraded", "problem"}:
            severity = "ok"
        if (
            diag.get("is_transcoding")
            or severity in {"degraded", "problem"}
            or str(s.get("state") or "").lower() == "buffering"
        ):
            needs_troubleshoot = True
        widgets.append(
            {
                "kind": "playback",
                "title": s.get("title") or "Plex Stream",
                "player": str(s.get("player") or s.get("product") or "Plex"),
                "state": str(s.get("state") or "playing"),
                "is_transcoding": bool(diag.get("is_transcoding")),
                "source_resolution": s.get("source_resolution"),
                "stream_resolution": s.get("stream_resolution"),
                "transcode_speed": diag.get("transcode_speed"),
                "reasons": [str(r) for r in (diag.get("reasons") or [])],
                "reason_codes": list(diag.get("reason_codes") or []),
                "severity": severity,
                "guide_id": _playback_guide_id(s),
            }
        )
    compact_sessions = [_compact_playback_session(s, is_admin=False) for s in sessions]
    out: dict[str, Any] = {"sessions": compact_sessions, "_widgets": widgets}
    if needs_troubleshoot:
        first_title = sessions[0].get("title") or "Plex"
        out["_options"] = _troubleshoot_options(
            ctx.locale,
            escalate_prompt=(
                f"Ειδοποίησε τον {settings.owner_display_name} για πρόβλημα αναπαραγωγής στο «{first_title}»."
                if el
                else f"Notify {settings.owner_display_name} about a playback issue with {first_title}."
            ),
        )
    return out


async def _fetch_tautulli_user_history(
    tautulli_user_id: str,
    *,
    length: int,
) -> list[dict[str, Any]]:
    """Fetch ungrouped Tautulli history, tolerating legacy test fakes without `grouping`."""
    fn = tautulli.get_user_history
    try:
        params = inspect.signature(fn).parameters
        supports_grouping = "grouping" in params or any(
            p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
    except (TypeError, ValueError):
        supports_grouping = True
    if supports_grouping:
        return await fn(tautulli_user_id, length=length, grouping=0)
    return await fn(tautulli_user_id, length=length)


async def get_my_playback_history(ctx: ToolContext, limit: int = 8) -> dict:
    """Recent Plex playback history and recurring transcode checkup for the caller."""
    el = ctx.locale == "el"
    if not tautulli.configured:
        return {"error": "Stream monitoring is not configured on this server."}
    if not ctx.user.tautulli_user_id:
        return {
            "history": [],
            "checkup": None,
            "note": "This user has no recorded Plex viewing history yet.",
            "_widgets": [
                {
                    "kind": "playback_history",
                    "items": [],
                    "checkup": None,
                    "had_transcode": False,
                }
            ],
            "_options": [_escalate_option(ctx.locale)],
        }

    tautulli_uid = ctx.user.tautulli_user_id
    safe_limit = max(1, min(int(limit or 8), 25))

    from app.routers import status as status_router

    get_hist_fn = getattr(tautulli, "get_history", None)
    checkup_fn = status_router._compute_playback_checkup
    cache_has = getattr(checkup_fn, "cache_has", None)
    cache_get = getattr(checkup_fn, "cache_get", None)
    cache_set = getattr(checkup_fn, "cache_set", None)
    has_cache_api = callable(cache_has) and callable(cache_get) and callable(cache_set)

    checkup_issue: dict[str, Any] | None = None
    if callable(get_hist_fn) or not has_cache_api:
        async def _fetch_fallback_history() -> list[dict[str, Any]]:
            if callable(get_hist_fn):
                return await get_hist_fn(user_id=tautulli_uid, length=safe_limit)
            return await _fetch_tautulli_user_history(tautulli_uid, length=safe_limit)

        async def _fetch_fallback_checkup() -> dict[str, Any] | None:
            try:
                return await checkup_fn(tautulli_uid)
            except Exception as exc:  # noqa: BLE001 - best-effort checkup
                log.debug("get_my_playback_history checkup skipped: %s", exc)
                return None

        history_res, checkup_res = await asyncio.gather(
            _fetch_fallback_history(),
            _fetch_fallback_checkup(),
            return_exceptions=True,
        )
        if isinstance(history_res, TRANSIENT_SERVICE_ERRORS):
            raise history_res
        if isinstance(history_res, IntegrationError):
            log.warning("get_my_playback_history failed: %s", history_res)
            return {
                "error": "The stream monitor is not responding right now.",
                "_options": [_escalate_option(ctx.locale)],
            }
        if isinstance(history_res, BaseException):
            raise history_res
        rows = history_res
        checkup_issue = None if isinstance(checkup_res, BaseException) else checkup_res
    elif cache_has(tautulli_uid):
        checkup_issue = cache_get(tautulli_uid)
        try:
            rows = await _fetch_tautulli_user_history(tautulli_uid, length=safe_limit)
        except TRANSIENT_SERVICE_ERRORS:
            raise
        except IntegrationError as exc:
            log.warning("get_my_playback_history failed: %s", exc)
            return {
                "error": "The stream monitor is not responding right now.",
                "_options": [_escalate_option(ctx.locale)],
            }
    else:
        try:
            rows = await _fetch_tautulli_user_history(
                tautulli_uid,
                length=max(safe_limit, 10),
            )
        except TRANSIENT_SERVICE_ERRORS:
            raise
        except IntegrationError as exc:
            log.warning("get_my_playback_history failed: %s", exc)
            return {
                "error": "The stream monitor is not responding right now.",
                "_options": [_escalate_option(ctx.locale)],
            }

        try:
            checkup_issue = await status_router._analyze_playback_checkup_rows((rows or [])[:10])
            cache_set(checkup_issue, tautulli_uid)
        except Exception as exc:  # noqa: BLE001 - best-effort checkup
            log.debug("get_my_playback_history checkup skipped: %s", exc)

    history: list[dict[str, Any]] = []
    had_transcode = False
    for row in (rows or [])[:safe_limit]:
        if not isinstance(row, dict):
            continue
        mtype = row.get("media_type")
        if mtype == "episode" and row.get("grandparent_title"):
            try:
                s_num = int(row.get("parent_media_index") or 0)
                e_num = int(row.get("media_index") or 0)
                ep_code = f"S{s_num:02d}E{e_num:02d}" if (s_num or e_num) else ""
            except (TypeError, ValueError):
                ep_code = ""
            ep_title = row.get("title") or ""
            base_title = f"{row.get('grandparent_title')} {ep_code}".strip()
            clean_title = f"{base_title} — {ep_title}" if ep_title else base_title
        else:
            clean_title = row.get("full_title") or row.get("title") or "Unknown"

        decision = str(row.get("transcode_decision") or "").strip().lower()
        is_transcoding = decision == "transcode"
        if is_transcoding:
            had_transcode = True

        entry: dict[str, Any] = {
            "title": clean_title,
            "media_type": mtype,
            "player": row.get("player") or row.get("product") or row.get("platform"),
            "is_transcoding": is_transcoding,
            "transcode_decision": row.get("transcode_decision"),
        }
        if row.get("video_decision"):
            entry["video_decision"] = row["video_decision"]
        if row.get("audio_decision"):
            entry["audio_decision"] = row["audio_decision"]
        if row.get("subtitle_decision"):
            entry["subtitle_decision"] = row["subtitle_decision"]
        if row.get("percent_complete") is not None:
            entry["percent_complete"] = row["percent_complete"]
        if watched := _format_unix_iso(row.get("stopped") or row.get("date") or row.get("started")):
            entry["watched_at"] = watched
        history.append(entry)

    _max_history_llm = 5
    transcode_count = sum(1 for r in history if r.get("is_transcoding"))
    if len(history) <= _max_history_llm:
        llm_source = history
    else:
        llm_source = sorted(
            history, key=lambda r: 0 if r.get("is_transcoding") else 1
        )[:_max_history_llm]

    compact_history: list[dict[str, Any]] = []
    for entry in llm_source:
        compact_row: dict[str, Any] = {
            "title": _truncate_text(str(entry["title"]), 80) or "Unknown",
            "is_transcoding": entry["is_transcoding"],
        }
        if entry.get("player"):
            compact_row["player"] = _truncate_text(str(entry["player"]), 40)
        if entry["is_transcoding"]:
            for key in ("transcode_decision", "video_decision", "audio_decision", "subtitle_decision"):
                if entry.get(key):
                    compact_row[key] = entry[key]
        compact_history.append(compact_row)

    out: dict[str, Any] = {
        "history": compact_history,
        "count": len(history),
        "transcode_count": transcode_count,
        "checkup": checkup_issue,
        "_widgets": [
            {
                "kind": "playback_history",
                "items": history,
                "checkup": checkup_issue,
                "had_transcode": had_transcode,
            }
        ],
    }
    if len(history) > _max_history_llm:
        out["history_truncated"] = True
    if not history:
        out["note"] = "No recent stopped or past streams were found for this user."
    elif checkup_issue or had_transcode:
        out["note"] = (
            "Explain any recurring conversion or quality bottleneck in plain words "
            "(unless caller is admin) and suggest the relevant fix."
        )
        out["_options"] = _troubleshoot_options(
            ctx.locale,
            escalate_prompt=(
                f"Ειδοποίησε τον {settings.owner_display_name} για πρόβλημα ποιότητας/αναπαραγωγής."
                if el
                else f"Notify {settings.owner_display_name} about a playback quality issue."
            ),
        )
    return out


async def get_server_load(ctx: ToolContext) -> dict:
    if not tautulli.configured:
        return {"error": "Stream monitoring is not configured on this server."}
    try:
        load = await tautulli.get_server_load()
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("get_server_load failed: %s", exc)
        return {"error": "The stream monitor is not responding right now."}

    return {
        **load,
        "privacy_note": (
            "These are anonymous totals. You do not know who is watching or what "
            "they are watching, and must not guess or imply otherwise."
        ),
    }


async def check_media(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    season: int | None = None,
) -> dict:
    """Availability and download progress for one title."""
    el = ctx.locale == "el"
    if not title or not title.strip():
        return {"error": "No title was provided."}

    results: list[dict] = []
    error_services: list[str] = []
    maintenance_labels: list[str] = []
    maintenance_errors: list[ServiceMaintenanceError] = []
    breaker_labels: list[str] = []
    breaker_errors: list[CircuitBreakerOpenError] = []

    def _consume_lookup_outcome(
        outcome: Any,
        log_prefix: str,
        service_key: str,
        *,
        record_error: bool = True,
    ) -> tuple[bool, Any]:
        label = _viewer_service_label(service_key, ctx.locale)
        if isinstance(outcome, ServiceMaintenanceError):
            log.info("%s skipped for %r: service in maintenance mode", log_prefix, title)
            maintenance_errors.append(outcome)
            maintenance_labels.append(label)
            return False, None
        if isinstance(outcome, CircuitBreakerOpenError):
            log.info(
                "%s skipped for %r: circuit breaker open (retry in %ds)",
                log_prefix,
                title,
                outcome.retry_after,
            )
            breaker_errors.append(outcome)
            breaker_labels.append(label)
            return False, None
        if isinstance(outcome, IntegrationError):
            log.warning("%s failed for %r: %s", log_prefix, title, outcome)
            if record_error and service_key not in error_services:
                error_services.append(service_key)
            return False, None
        if isinstance(outcome, BaseException):
            raise outcome
        return True, outcome

    want_radarr = media_type in (None, "movie") and radarr.configured
    want_sonarr = media_type in (None, "show") and sonarr.configured
    want_plex = plex.configured

    tasks: list[tuple[str, Any]] = []
    if want_radarr:
        tasks.append(("radarr", radarr.describe(title)))
    if want_sonarr:
        tasks.append(("sonarr", sonarr.describe(title, season)))
    if want_plex:
        tasks.append(("plex", plex.search(title)))

    raw_outcomes = (
        await asyncio.gather(*(coro for _, coro in tasks), return_exceptions=True)
        if tasks
        else []
    )
    outcomes = dict(zip((name for name, _ in tasks), raw_outcomes))

    radarr_ok = False
    if want_radarr:
        radarr_ok, radarr_res = _consume_lookup_outcome(
            outcomes["radarr"],
            "Radarr lookup",
            "radarr",
        )
        if radarr_ok and radarr_res:
            results.append(radarr_res)

    sonarr_ok = False
    if want_sonarr:
        sonarr_ok, sonarr_res = _consume_lookup_outcome(
            outcomes["sonarr"],
            "Sonarr lookup",
            "sonarr",
        )
        if sonarr_ok and sonarr_res:
            results.append(sonarr_res)

    # Plex is authoritative for anything added by hand, outside the *arrs.
    plex_hits: list[dict] = []
    if want_plex:
        plex_ok, plex_res = _consume_lookup_outcome(
            outcomes["plex"],
            "Plex search",
            "plex",
            record_error=False,
        )
        if plex_ok:
            plex_hits = plex_res

    deferred_errors: list[IntegrationError] = [*maintenance_errors, *breaker_errors]
    if tasks and len(deferred_errors) == len(tasks):
        if len(deferred_errors) == 1:
            raise deferred_errors[0]
        if maintenance_errors and not breaker_errors:
            return build_maintenance_tool_result("media", ctx.locale)
        max_retry = max(e.retry_after for e in breaker_errors)
        return build_circuit_breaker_tool_result("media", max_retry, ctx.locale)

    def _attach_partial_deferred(target_payload: dict[str, Any]) -> None:
        if maintenance_labels:
            target_payload["maintenance"] = True
            target_payload["maintenance_note"] = _partial_maintenance_note(
                maintenance_labels, ctx.locale
            )
        if breaker_labels:
            max_retry = max(e.retry_after for e in breaker_errors)
            target_payload["circuit_breaker_open"] = True
            target_payload["retry_after"] = max_retry
            target_payload["circuit_breaker_note"] = _partial_circuit_breaker_note(
                breaker_labels, max_retry, ctx.locale
            )

    from app.integrations.downloads import (
        clean_media_title,
        download_monitoring_configured,
        fetch_targeted_download_enrichment,
        find_user_download,
        user_can_see_media_download,
    )

    if not results:
        if plex_hits:
            best = plex_hits[0]
            rk = best.get("rating_key")
            plex_url = (
                plex.build_plex_web_url(str(rk))
                if rk and plex.configured and settings.plex_machine_id
                else None
            )
            mtype = best.get("media_type") or "movie"
            plex_payload: dict[str, Any] = {
                "found": True,
                "title": best["title"],
                "year": best.get("year"),
                "media_type": mtype,
                "on_server": True,
                "in_library": True,
                "note": "Found directly in the Plex library.",
                "_widgets": [
                    {
                        "kind": "media_status",
                        "title": best["title"],
                        "year": best.get("year"),
                        "media_type": mtype,
                        "poster": None,
                        "on_server": True,
                        "in_library": True,
                        "plex_url": plex_url,
                        "resolution": None,
                        "held_by_limit": False,
                        "downloading": None,
                    }
                ],
            }
            _attach_partial_deferred(plex_payload)
            return plex_payload
        # Fallback to direct qBittorrent lookup in qBittorrent-only mode, or
        # privacy-filtered find_user_download when an Arr lookup failed.
        if qbittorrent.configured and (
            (not radarr.configured and not sonarr.configured) or bool(error_services)
        ):
            try:
                if not radarr.configured and not sonarr.configured:
                    qb_match = await qbittorrent.find_download(title)
                else:
                    qb_match = await find_user_download(ctx.user, title)
                if qb_match:
                    st = qb_match["state"]
                    dl_svc_label = _viewer_service_label("qbittorrent", ctx.locale)
                    if st == "downloading":
                        note = (
                            f"Αυτή τη στιγμή γίνεται λήψη από την υπηρεσία λήψεων "
                            f"({qb_match['progress']}%, ταχύτητα: {qb_match['download_speed_human']}, "
                            f"ETA: {qb_match['eta_human']})."
                            if el
                            else (
                                f"Currently downloading via {dl_svc_label} ({qb_match['progress']}%, "
                                f"speed: {qb_match['download_speed_human']}, ETA: {qb_match['eta_human']})."
                            )
                        )
                    elif st == "paused":
                        note = (
                            f"Η λήψη είναι σε παύση στην υπηρεσία λήψεων ({qb_match['progress']}%)."
                            if el
                            else f"Download is paused in {dl_svc_label} ({qb_match['progress']}%)."
                        )
                    elif st in ("seeding", "completed"):
                        note = (
                            f"Η λήψη ολοκληρώθηκε στην υπηρεσία λήψεων ({qb_match['progress']}%)."
                            if el
                            else f"Download is complete in {dl_svc_label} ({st}, {qb_match['progress']}%)."
                        )
                    else:
                        note = (
                            f"Κατάσταση λήψης στην υπηρεσία λήψεων: {st} "
                            f"({qb_match['progress']}%, ETA: {qb_match['eta_human']})."
                            if el
                            else (
                                f"Download status in {dl_svc_label}: {st} "
                                f"({qb_match['progress']}%, ETA: {qb_match['eta_human']})."
                            )
                        )

                    clean_match_title = qb_match.get("title") or qb_match["name"]
                    stuck_info = _stuck_fields(qb_match)
                    qb_has_live_speed = bool(qb_match.get("has_live_speed", qbittorrent.configured))
                    dl_info = _compact_check_media_download_entry(
                        {
                            "status": qb_match["state"],
                            "progress_percent": qb_match["progress"],
                            "download_speed": _display_speed(
                                qb_match.get("download_speed_human"),
                                has_live_speed=qb_has_live_speed,
                            ),
                            "eta": _clean_eta(qb_match.get("eta_human")),
                            "name": clean_match_title,
                            **stuck_info,
                        }
                    )
                    fallback_payload: dict[str, Any] = {
                        "found": True,
                        "title": clean_match_title,
                        "on_server": False,
                        "in_library": False,
                        "downloading": dl_info,
                        "note": note,
                        "_widgets": [
                            {
                                "kind": "media_status",
                                "title": clean_match_title,
                                "year": None,
                                "media_type": media_type or "movie",
                                "poster": None,
                                "on_server": False,
                                "in_library": False,
                                "plex_url": None,
                                "resolution": None,
                                "held_by_limit": False,
                                "downloading": {
                                    "status": str(qb_match["state"]),
                                    "progress_percent": float(qb_match["progress"] or 0),
                                    "speed": _display_speed(
                                        qb_match.get("download_speed_human"),
                                        has_live_speed=qb_has_live_speed,
                                    ),
                                    "eta": _clean_eta(qb_match.get("eta_human")),
                                    "stuck": bool(stuck_info.get("stuck")),
                                    "stuck_reason": stuck_info.get("stuck_reason"),
                                    "stuck_explanation": stuck_info.get("stuck_explanation"),
                                    "needs_owner": bool(stuck_info.get("needs_owner")),
                                },
                            }
                        ],
                    }
                    if error_services:
                        fallback_payload["partial"] = _format_partial_unresponsive_sentence(
                            error_services, ctx.locale
                        )
                    _attach_partial_deferred(fallback_payload)
                    return fallback_payload
            except TRANSIENT_SERVICE_ERRORS as exc:
                if not tasks:
                    raise
                dl_label = _viewer_service_label("qbittorrent", ctx.locale)
                if isinstance(exc, CircuitBreakerOpenError):
                    log.info(
                        "qBittorrent fallback lookup skipped for %r: circuit breaker open (retry in %ds)",
                        title,
                        exc.retry_after,
                    )
                    breaker_errors.append(exc)
                    breaker_labels.append(dl_label)
                else:
                    log.info(
                        "qBittorrent fallback lookup skipped for %r: service in maintenance mode",
                        title,
                    )
                    maintenance_errors.append(exc)
                    maintenance_labels.append(dl_label)
            except IntegrationError:
                pass
        clean_title = title.strip()
        can_request = ctx.user.role == Role.ADMIN or bool(getattr(ctx.user, "can_request", True))
        not_found_options: list[dict[str, str]] = []
        if can_request:
            not_found_options.append(
                _opt(
                    f"Αίτημα «{clean_title}»" if el else f"Request {clean_title}",
                    prompt=(
                        f"Θέλω να ζητήσω το «{clean_title}»."
                        if el
                        else f"Please request {clean_title}."
                    ),
                    intent="prompt",
                )
            )
        not_found_options.append(
            _opt(
                "Τι προστέθηκε πρόσφατα" if el else "What's new on Plex",
                prompt=(
                    "Τι προστέθηκε πρόσφατα στο Plex;"
                    if el
                    else "What was recently added to Plex?"
                ),
                intent="prompt",
            )
        )
        if error_services or not can_request:
            not_found_options.append(_escalate_option(ctx.locale))
        if can_request and not error_services:
            not_found_note = "No match. Check the spelling with the user, or offer to request it."
        elif can_request:
            not_found_note = (
                "Δεν βρέθηκε αντιστοιχία. Έλεγξε την ορθογραφία με τον χρήστη ή πρότεινε να το ζητήσει."
                if el
                else "No match. Check the spelling with the user, or offer to request it."
            )
        else:
            not_found_note = (
                f"Δεν βρέθηκε αντιστοιχία. Έλεγξε την ορθογραφία με τον χρήστη. "
                f"Τα αιτήματα είναι απενεργοποιημένα για αυτόν τον λογαριασμό — "
                f"πρότεινε να ειδοποιήσετε τον {settings.owner_display_name}."
                if el
                else (
                    f"No match. Check the spelling with the user. "
                    f"Media requests are disabled for this account — "
                    f"offer to notify {settings.owner_display_name} instead."
                )
            )
        if error_services:
            err_sentence = _format_partial_unresponsive_sentence(error_services, ctx.locale)
            not_found_note += (
                f" Σημείωση: {err_sentence}" if el else f" Note: {err_sentence}"
            )
        if maintenance_labels:
            not_found_note += f" {_partial_maintenance_note(maintenance_labels, ctx.locale)}"
        if breaker_labels:
            max_retry = max(e.retry_after for e in breaker_errors)
            not_found_note += (
                f" {_partial_circuit_breaker_note(breaker_labels, max_retry, ctx.locale)}"
            )
        not_found_payload: dict[str, Any] = {
            "found": False,
            "title": title,
            "on_server": False,
            "note": not_found_note,
            "_options": not_found_options,
        }
        _attach_partial_deferred(not_found_payload)
        return not_found_payload

    # Prefer a result that is actually playable, then one that is at least known.
    results.sort(key=lambda r: (r.get("available", False), r.get("in_library", False)),
                 reverse=True)
    best = results[0]

    plex_titles = {h["title"].lower() for h in plex_hits if h.get("title")}
    on_server = bool(best.get("available")) or (
        str(best.get("title", "")).lower() in plex_titles
    )
    in_library = bool(best.get("in_library"))
    poster = best.get("poster")
    best_title = str(best.get("title") or title)
    best_media_type = best.get("media_type")

    non_special_seasons = [
        {
            "season": s.get("season"),
            "episode_file_count": s.get("episode_file_count"),
            "episode_count": s.get("episode_count"),
        }
        for s in (best.get("seasons") or [])
        if s.get("season") is not None and int(s.get("season")) > 0
    ]

    raw_arr_downloads = (
        best.get("downloads") if best_media_type == "show" else best.get("download")
    )
    has_arr_downloads = bool(raw_arr_downloads)

    arr_queue_degraded = (
        (not radarr.configured and not sonarr.configured)
        or (best_media_type == "movie" and not radarr_ok)
        or (best_media_type == "show" and not sonarr_ok)
        or (best_media_type not in {"movie", "show"} and not (radarr_ok or sonarr_ok))
        or (
            media_type is None
            and ((want_radarr and not radarr_ok) or (want_sonarr and not sonarr_ok))
        )
    )
    need_fallback_download = (
        not has_arr_downloads
        and not on_server
        and arr_queue_degraded
        and download_monitoring_configured()
    )
    need_targeted_enrichment = has_arr_downloads and qbittorrent.configured
    need_can_see_dl = bool(
        has_arr_downloads
        or need_fallback_download
        or (
            best_media_type == "show"
            and (
                non_special_seasons
                or best.get("episode_file_count") is not None
                or best.get("episode_count") is not None
            )
        )
    )

    enrichment_entries: list[dict[str, Any]] = []
    if isinstance(raw_arr_downloads, dict):
        enrichment_entries = [raw_arr_downloads]
    elif isinstance(raw_arr_downloads, list):
        enrichment_entries = [e for e in raw_arr_downloads if isinstance(e, dict)]

    async def _safe_find_user_download() -> dict[str, Any] | None:
        try:
            return await find_user_download(ctx.user, best_title)
        except (IntegrationError, ServiceMaintenanceError) as exc:
            log.debug("Download check_media lookup failed: %s", exc)
            return None

    post_tasks: list[tuple[str, Any]] = []
    if on_server and plex.configured and settings.plex_machine_id:
        post_tasks.append((
            "plex_url",
            _resolve_plex_url_from_hits(
                plex_hits,
                best_title,
                best.get("year"),
                best_media_type,
            ),
        ))
    if not on_server and pulsarr.configured:
        post_tasks.append(("limit_summary", _fetch_limit_summary(ctx)))
    if need_can_see_dl:
        post_tasks.append((
            "can_see_dl",
            user_can_see_media_download(ctx.user, best_media_type, best.get("tags")),
        ))
    if need_targeted_enrichment and enrichment_entries:
        is_admin = getattr(ctx.user, "role", None) in {Role.ADMIN, "admin"}
        post_tasks.append((
            "enrichment",
            fetch_targeted_download_enrichment(
                enrichment_entries,
                title=best_title,
                is_admin=is_admin,
            ),
        ))
    elif need_fallback_download:
        post_tasks.append(("fallback_dl", _safe_find_user_download()))

    raw_post_outcomes = (
        await asyncio.gather(*(coro for _, coro in post_tasks), return_exceptions=True)
        if post_tasks
        else []
    )
    post_outcomes = dict(zip((name for name, _ in post_tasks), raw_post_outcomes))

    if "can_see_dl" in post_outcomes and isinstance(post_outcomes["can_see_dl"], BaseException):
        raise post_outcomes["can_see_dl"]
    for task_name, task_res in post_outcomes.items():
        if isinstance(task_res, BaseException) and not isinstance(task_res, Exception):
            raise task_res

    plex_url: str | None = (
        post_outcomes["plex_url"]
        if "plex_url" in post_outcomes and not isinstance(post_outcomes["plex_url"], BaseException)
        else None
    )
    limit_summary: dict[str, Any] | None = (
        post_outcomes["limit_summary"]
        if "limit_summary" in post_outcomes
        and not isinstance(post_outcomes["limit_summary"], BaseException)
        else None
    )
    can_see_dl = bool(post_outcomes.get("can_see_dl", False))
    enriched_by_idx: dict[int, dict[str, Any]] = (
        post_outcomes["enrichment"]
        if "enrichment" in post_outcomes
        and isinstance(post_outcomes["enrichment"], dict)
        else {}
    )
    fallback_dl_match: dict[str, Any] | None = (
        post_outcomes["fallback_dl"]
        if "fallback_dl" in post_outcomes
        and isinstance(post_outcomes["fallback_dl"], dict)
        else None
    )

    payload: dict[str, Any] = {
        "found": True,
        "title": best.get("title"),
        "year": best.get("year"),
        "media_type": best_media_type,
        "on_server": on_server,
        "in_library": in_library,
    }
    if best.get("resolution"):
        payload["resolution"] = best.get("resolution")
    compact_alts = [
        {"title": a.get("title"), "year": a.get("year")}
        for a in (best.get("alternatives") or [])[:3]
        if isinstance(a, dict) and a.get("title")
    ]
    if compact_alts:
        payload["alternatives"] = compact_alts

    clean_name = clean_media_title(best_title, year=best.get("year"))

    def _strip_internal_fields(entry: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in entry.items() if not k.startswith("_")}

    def _apply_qb_enrichment(target: dict[str, Any], qb_match: dict[str, Any]) -> None:
        speed = _display_speed(
            qb_match.get("download_speed_human"),
            has_live_speed=bool(qb_match.get("has_live_speed", qbittorrent.configured)),
        )
        if speed is not None:
            target["download_speed"] = speed
        if eta := _clean_eta(qb_match.get("eta_human")):
            target["eta"] = eta
        target["name"] = clean_name or qb_match.get("title") or qb_match["name"]
        # Without this a stuck item reads as "downloading, 100%",
        # which is the single most misleading thing the agent
        # could say about a request that has actually failed.
        # Preserve any existing Arr stuck verdict (Arr wins over torrent).
        if not target.get("stuck"):
            target.update(_stuck_fields(qb_match))

    if can_see_dl:
        if best_media_type == "show":
            if non_special_seasons:
                payload["seasons_summary"] = ", ".join(
                    f"S{s['season']}:{s.get('episode_file_count') or 0}/{s.get('episode_count') or 0}"
                    for s in non_special_seasons[:12]
                )
            if best.get("episode_file_count") is not None:
                payload["episode_file_count"] = best.get("episode_file_count")
            if best.get("episode_count") is not None:
                payload["episode_count"] = best.get("episode_count")
            if isinstance(raw_arr_downloads, list) and raw_arr_downloads:
                payload["downloading"] = [
                    _strip_internal_fields(entry) if isinstance(entry, dict) else entry
                    for entry in raw_arr_downloads
                ]
        elif isinstance(raw_arr_downloads, dict) and raw_arr_downloads:
            payload["downloading"] = _strip_internal_fields(raw_arr_downloads)

        if not payload.get("downloading") and fallback_dl_match:
            payload["downloading"] = {
                "status": fallback_dl_match["state"],
                "progress_percent": fallback_dl_match["progress"],
                "download_speed": _display_speed(
                    fallback_dl_match.get("download_speed_human"),
                    has_live_speed=bool(
                        fallback_dl_match.get("has_live_speed", qbittorrent.configured)
                    ),
                ),
                "eta": _clean_eta(fallback_dl_match.get("eta_human")),
                "name": clean_name or fallback_dl_match.get("title") or fallback_dl_match["name"],
                **_stuck_fields(fallback_dl_match),
            }
        elif payload.get("downloading") and enriched_by_idx:
            if isinstance(payload["downloading"], dict):
                if 0 in enriched_by_idx:
                    _apply_qb_enrichment(payload["downloading"], enriched_by_idx[0])
            elif isinstance(payload["downloading"], list):
                dict_items = [
                    entry for entry in payload["downloading"] if isinstance(entry, dict)
                ]
                for idx, entry in enumerate(dict_items):
                    if idx in enriched_by_idx:
                        _apply_qb_enrichment(entry, enriched_by_idx[idx])

    held_by_limit = False
    if not on_server and limit_summary:
        pending_items = limit_summary.get("pending_items") or []
        wl_items = limit_summary.get("watchlist_items") or []
        if any(_matches_title(best_title, p.get("title") or "") for p in pending_items):
            held_by_limit = True
        elif (
            not in_library
            and is_limited_for(limit_summary, best_media_type)
            and any(_matches_title(best_title, w.get("title") or "") for w in wl_items)
        ):
            held_by_limit = True
    payload["held_by_limit"] = held_by_limit

    if not on_server and not payload.get("downloading"):
        if held_by_limit:
            payload["note"] = (
                "On the user's Plex watchlist, currently held because their request "
                "limit is reached. Tell them to watch existing watchlisted items or "
                "remove items they no longer want."
            )
        else:
            can_request = ctx.user.role == Role.ADMIN or bool(getattr(ctx.user, "can_request", True))
            if not in_library:
                if can_request:
                    payload["note"] = "Not on the server and not downloading. Offer to request it."
                else:
                    payload["note"] = (
                        f"Δεν υπάρχει στον server και δεν κατεβαίνει. Τα αιτήματα είναι απενεργοποιημένα "
                        f"για αυτόν τον λογαριασμό — πρότεινε να ειδοποιήσετε τον {settings.owner_display_name}."
                        if el
                        else (
                            f"Not on the server and not downloading. Media requests are disabled "
                            f"for this account — offer to notify {settings.owner_display_name} instead."
                        )
                    )
            else:
                payload["note"] = (
                    "Tracked by the server but no file yet — nothing is downloading "
                    "at the moment."
                )
    if error_services:
        payload["partial"] = _format_partial_unresponsive_sentence(error_services, ctx.locale)
    _attach_partial_deferred(payload)

    dl_widget: dict[str, Any] | None = None
    raw_dl = payload.get("downloading")
    if isinstance(raw_dl, dict):
        dl_widget = {
            "status": str(raw_dl.get("status") or "downloading"),
            "progress_percent": float(raw_dl.get("progress_percent") or 0),
            "speed": _display_speed(
                raw_dl.get("speed") or raw_dl.get("download_speed"),
                has_live_speed=bool(raw_dl.get("has_live_speed", qbittorrent.configured)),
            ),
            "eta": _clean_eta(raw_dl.get("eta") or raw_dl.get("time_left")),
            "stuck": bool(raw_dl.get("stuck")),
            "stuck_reason": raw_dl.get("stuck_reason"),
            "stuck_explanation": raw_dl.get("stuck_explanation"),
            "needs_owner": bool(raw_dl.get("needs_owner")),
        }
    elif isinstance(raw_dl, list) and raw_dl:
        dict_entries = [entry for entry in raw_dl if isinstance(entry, dict)]
        if dict_entries:
            primary_dl = (
                next((d for d in dict_entries if d.get("stuck") and d.get("needs_owner")), None)
                or next((d for d in dict_entries if d.get("stuck")), None)
                or next((d for d in dict_entries if d.get("download_speed") or d.get("speed")), None)
                or dict_entries[0]
            )
            dl_widget = {
                "status": str(primary_dl.get("status") or "downloading"),
                "progress_percent": float(primary_dl.get("progress_percent") or 0),
                "speed": _display_speed(
                    primary_dl.get("speed") or primary_dl.get("download_speed"),
                    has_live_speed=bool(primary_dl.get("has_live_speed", qbittorrent.configured)),
                ),
                "eta": _clean_eta(primary_dl.get("eta") or primary_dl.get("time_left")),
                "stuck": bool(primary_dl.get("stuck")),
                "stuck_reason": primary_dl.get("stuck_reason"),
                "stuck_explanation": primary_dl.get("stuck_explanation"),
                "needs_owner": bool(primary_dl.get("needs_owner")),
            }

    if raw_dl is not None:
        compacted_dl, total_dl_count = _compact_check_media_downloads(raw_dl)
        payload["downloading"] = compacted_dl
        if total_dl_count is not None:
            payload["downloading_count"] = total_dl_count

    resolved_title = str(payload.get("title") or title)
    if held_by_limit:
        payload["_options"] = [
            _opt(
                "Αιτήματα & Watchlist" if el else "My requests & Watchlist",
                prompt=(
                    "Δείξε μου τα αιτήματά μου και τη watchlist μου."
                    if el
                    else "Show my requests and watchlist."
                ),
                intent="prompt",
            ),
            _opt(
                "Οδηγός Watchlist" if el else "Watchlist guide",
                prompt=(
                    "Πώς διαχειρίζομαι τα αιτήματα στη watchlist;"
                    if el
                    else "How do I manage items on my watchlist?"
                ),
                intent="prompt",
            ),
            _escalate_option(
                ctx.locale,
                prompt=(
                    f"Ειδοποίησε τον {settings.owner_display_name} για το όριο αιτημάτων μου ({resolved_title})."
                    if el
                    else f"Notify {settings.owner_display_name} about my request limit for {resolved_title}."
                ),
            ),
        ]
    elif dl_widget and dl_widget.get("stuck"):
        dl_opts: list[dict[str, str]] = []
        if dl_widget.get("needs_owner"):
            dl_opts.append(
                _escalate_option(
                    ctx.locale,
                    prompt=(
                        f"Ειδοποίησε τον {settings.owner_display_name} ότι κόλλησε η λήψη για το «{resolved_title}»."
                        if el
                        else f"Notify {settings.owner_display_name} that the download for {resolved_title} is stuck."
                    ),
                )
            )
        dl_opts.append(
            _opt(
                "Κατάσταση λήψεων" if el else "Check downloads",
                prompt="Πώς πάνε οι λήψεις μου;" if el else "Check my active downloads.",
                intent="prompt",
            )
        )
        payload["_options"] = dl_opts

    widget: dict[str, Any] = {
        "kind": "media_status",
        "title": resolved_title,
        "year": payload.get("year"),
        "media_type": str(payload.get("media_type") or "movie"),
        "poster": poster,
        "on_server": on_server,
        "in_library": in_library,
        "plex_url": plex_url,
        "resolution": payload.get("resolution"),
        "held_by_limit": held_by_limit,
        "downloading": dl_widget,
    }
    if payload.get("media_type") == "show" and non_special_seasons:
        widget["seasons"] = non_special_seasons
    payload["_widgets"] = [widget]

    return payload


_CHECK_MEDIA_MAX_NON_STUCK_DOWNLOADS = 5


def _compact_check_media_download_entry(entry: dict[str, Any]) -> dict[str, Any]:
    """Compact a single ``check_media`` download dict for the LLM payload.

    Drops internal keys, keys with ``None`` values, and false health flags
    (``stuck: False``, ``needs_owner: False``) on healthy items.
    """
    is_stuck = bool(entry.get("stuck"))
    compact: dict[str, Any] = {}
    for k, v in entry.items():
        if k.startswith("_") or v is None:
            continue
        if not is_stuck and k in {"stuck", "needs_owner"} and v is False:
            continue
        compact[k] = v
    return compact


def _compact_check_media_downloads(raw_dl: Any) -> tuple[Any, int | None]:
    """Compact ``check_media`` download entries and cap healthy list items at 5.

    Returns ``(compacted_value, total_count_if_truncated)``.
    """
    if isinstance(raw_dl, dict):
        return _compact_check_media_download_entry(raw_dl), None
    if isinstance(raw_dl, list):
        kept: list[Any] = []
        non_stuck_included = 0
        for item in raw_dl:
            if isinstance(item, dict):
                if item.get("stuck"):
                    kept.append(_compact_check_media_download_entry(item))
                elif non_stuck_included < _CHECK_MEDIA_MAX_NON_STUCK_DOWNLOADS:
                    kept.append(_compact_check_media_download_entry(item))
                    non_stuck_included += 1
            elif non_stuck_included < _CHECK_MEDIA_MAX_NON_STUCK_DOWNLOADS:
                kept.append(item)
                non_stuck_included += 1
        truncated_total = len(raw_dl) if len(raw_dl) > len(kept) else None
        return kept, truncated_total
    return raw_dl, None


_MEDIA_YEAR_RE = re.compile(r"\s*[\(\[]\s*((?:19|20)\d{2})\s*[\)\]]\s*")


async def get_media_tracks(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
    season: int | None = None,
    episode: int | None = None,
) -> dict:
    """Inspect Plex video, HDR/Dolby Vision, audio, and subtitle tracks for a title."""
    el = ctx.locale == "el"
    if not plex.configured:
        return {"error": "Plex is not configured on this server."}
    if not title or not title.strip():
        return {"error": "No title was provided."}

    clean_query = title.strip()
    inferred_year = year
    if match := _MEDIA_YEAR_RE.search(clean_query):
        if inferred_year is None:
            inferred_year = int(match.group(1))
        stripped = _MEDIA_YEAR_RE.sub(" ", clean_query).strip()
        if stripped:
            clean_query = stripped

    try:
        hits = await plex.search(title.strip(), limit=8)
        if not hits and clean_query != title.strip():
            hits = await plex.search(clean_query, limit=8)
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("get_media_tracks search failed for %r: %s", title, exc)
        return {"error": "Plex is not responding right now."}

    wanted_type = media_type
    if not wanted_type and (season is not None or episode is not None):
        wanted_type = "show"

    pool = [h for h in (hits or []) if isinstance(h, dict)]
    if wanted_type in {"movie", "show"}:
        pool = [h for h in pool if h.get("media_type") == wanted_type]

    if not pool:
        return {
            "found": False,
            "title": title,
            "note": f"'{title}' was not found in the Plex library.",
            "_options": [
                _opt(
                    f"Έλεγχος «{clean_query}»" if el else f"Check {clean_query}",
                    prompt=(
                        f"Υπάρχει το «{clean_query}» στον server;"
                        if el
                        else f"Is {clean_query} on the server?"
                    ),
                    intent="prompt",
                )
            ],
        }

    def _hit_score(h: dict) -> tuple[int, int, int]:
        h_title = str(h.get("title") or "")
        exact = 1 if h_title.strip().lower() == clean_query.lower() else 0
        matched = 1 if (exact or _matches_title(clean_query, h_title)) else 0
        h_year = h.get("year")
        year_ok = 1 if (inferred_year and h_year and abs(int(h_year) - int(inferred_year)) <= 1) else 0
        return (exact, year_ok, matched)

    pool.sort(key=_hit_score, reverse=True)
    best = pool[0]
    rk = str(best.get("rating_key") or "")
    resolved_type = str(best.get("media_type") or wanted_type or "movie")
    resolved_title = str(best.get("title") or clean_query)
    resolved_year = best.get("year") or inferred_year
    resolved_season = int(season) if season is not None else None
    resolved_episode = int(episode) if episode is not None else None

    target_rk = rk
    sampled_note: str | None = None
    if resolved_type == "show":
        if resolved_season is not None and resolved_episode is not None:
            try:
                ep_keys = await plex.episode_keys(rk, resolved_season, [resolved_episode])
            except TRANSIENT_SERVICE_ERRORS:
                raise
            except IntegrationError as exc:
                log.warning("get_media_tracks episode lookup failed: %s", exc)
                return {"error": "Plex could not load episode details right now."}
            if not ep_keys:
                return {
                    "found": False,
                    "title": resolved_title,
                    "media_type": "show",
                    "season": resolved_season,
                    "episode": resolved_episode,
                    "note": (
                        f"S{resolved_season:02d}E{resolved_episode:02d} of '{resolved_title}' "
                        "was not found on Plex."
                    ),
                }
            target_rk = str(ep_keys[0])
        else:
            sample_season = resolved_season if resolved_season is not None else 1
            ep_keys = []
            try:
                ep_keys = await plex.episode_keys(rk, sample_season, [1])
            except TRANSIENT_SERVICE_ERRORS:
                raise
            except IntegrationError:
                ep_keys = []
            if ep_keys:
                target_rk = str(ep_keys[0])
                resolved_season = sample_season
                resolved_episode = 1
                sampled_note = (
                    f"Sampled S{resolved_season:02d}E01 since no specific episode was requested."
                )

    try:
        tracks = await plex.get_media_tracks(target_rk)
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("get_media_tracks track lookup failed for %r (%s): %s", resolved_title, target_rk, exc)
        return {"error": "Plex could not load media tracks right now."}
    if tracks is None:
        return {
            "found": False,
            "title": resolved_title,
            "note": f"Could not read media tracks for '{resolved_title}' from Plex.",
        }

    video = tracks.get("video")
    audio = list(tracks.get("audio") or [])
    subs = list(tracks.get("subtitles") or [])

    if resolved_type == "show" and (resolved_season is None or resolved_episode is None) and not (
        video or audio or subs
    ):
        return {
            "found": False,
            "title": resolved_title,
            "media_type": "show",
            "note": "Specify both season and episode to inspect tracks for this TV series.",
        }

    plex_url = plex.build_plex_web_url(target_rk) if settings.plex_machine_id else None
    is_admin = getattr(ctx.user, "role", None) == Role.ADMIN

    _max_audio_llm = 5
    _max_subs_llm = 8
    compact_audio = [
        {
            k: v
            for k, v in {
                "language": a.get("language"),
                "codec": a.get("codec") if is_admin else None,
                "channels": a.get("channels"),
                "title": _truncate_text(a.get("title"), 60) if a.get("title") else None,
            }.items()
            if v is not None
        }
        for a in audio[:_max_audio_llm]
    ]
    compact_subs = [
        {
            k: v
            for k, v in {
                "language": s.get("language"),
                "codec": s.get("codec") if is_admin else None,
                "forced": s.get("forced") or None,
                "external": s.get("external") or None,
            }.items()
            if v is not None
        }
        for s in subs[:_max_subs_llm]
    ]
    compact_video = None
    if isinstance(video, dict):
        compact_video = {
            k: v
            for k, v in {
                "resolution": video.get("resolution"),
                "hdr": video.get("hdr"),
                "dovi": video.get("dovi"),
                "codec": video.get("codec") if is_admin else None,
                "bitrate": video.get("bitrate") if is_admin else None,
            }.items()
            if v is not None
        }

    out: dict[str, Any] = _strip_none(
        {
            "found": True,
            "title": _truncate_text(resolved_title, 80) or resolved_title,
            "year": resolved_year,
            "media_type": resolved_type,
            "season": resolved_season,
            "episode": resolved_episode,
            "video": compact_video,
            "audio": compact_audio,
            "subtitles": compact_subs,
            "audio_total": len(audio) if len(audio) > _max_audio_llm else None,
            "subtitles_total": len(subs) if len(subs) > _max_subs_llm else None,
            "note": (
                sampled_note
                or (
                    "An interactive tracks card is shown below. Summarize concisely without listing every track."
                )
            ),
        }
    )
    out["_widgets"] = [
        {
            "kind": "media_tracks",
            "title": resolved_title,
            "year": resolved_year,
            "media_type": resolved_type,
            "season": resolved_season,
            "episode": resolved_episode,
            "plex_url": plex_url,
            "video": video,
            "audio": audio,
            "subtitles": subs,
        }
    ]
    if not any(
        "greek" in str(s.get("language") or "").lower()
        or str(s.get("language_code") or "").lower() in {"el", "ell", "gre"}
        for s in subs
    ) and omnisub.configured:
        out["_options"] = [
            _opt(
                "Έλεγχος ελληνικών υποτίτλων" if el else "Check Greek subtitles",
                prompt=(
                    f"Έχει ελληνικούς υπότιτλους το «{resolved_title}»;"
                    if el
                    else f"Does {resolved_title} have Greek subtitles?"
                ),
                intent="prompt",
            )
        ]
    return out


async def get_whats_new_and_upcoming(ctx: ToolContext, kind: str = "both") -> dict:
    """Recently added Plex titles and upcoming Radarr/Sonarr calendar releases."""
    clean_kind = (kind or "both").strip().lower()
    if clean_kind not in {"recent", "upcoming", "both"}:
        clean_kind = "both"

    want_recent = clean_kind in {"recent", "both"}
    want_upcoming = clean_kind in {"upcoming", "both"}

    calendar = await fetch_upcoming_and_recent(
        days=14,
        limit=12,
        include_recent=want_recent,
        include_upcoming=want_upcoming,
        missing_title_fallback=None,
    )

    el = ctx.locale == "el"
    degraded = calendar["degraded"]
    maintenance_services = set(calendar.get("maintenance") or ())
    raw_breakers = calendar.get("circuit_breakers")
    circuit_breakers: dict[str, int] = (
        {
            str(src).strip().lower(): max(0, int(retry_after))
            for src, retry_after in raw_breakers.items()
            if str(src).strip()
        }
        if isinstance(raw_breakers, dict)
        else {}
    )
    errors: list[str] = []
    partial_sources: list[str] = []
    maintenance_labels: list[str] = []
    maintenance_errors: list[ServiceMaintenanceError] = []
    breaker_labels: list[str] = []
    breaker_errors: list[CircuitBreakerOpenError] = []
    requested_configured_count = (
        (1 if (want_recent and plex.configured) else 0)
        + (1 if (want_upcoming and radarr.configured) else 0)
        + (1 if (want_upcoming and sonarr.configured) else 0)
    )
    for svc_key, label, el_label, source_code in (
        ("plex", "Plex", "το Plex", "plex"),
        ("radarr", "movies calendar", "το ημερολόγιο ταινιών", "radarr_calendar"),
        ("sonarr", "series calendar", "το ημερολόγιο σειρών", "sonarr_calendar"),
    ):
        if svc_key in maintenance_services:
            maintenance_errors.append(ServiceMaintenanceError(svc_key))
            maintenance_labels.append(el_label if el else label)
        elif svc_key in circuit_breakers:
            breaker_errors.append(
                CircuitBreakerOpenError(svc_key, retry_after=circuit_breakers[svc_key])
            )
            breaker_labels.append(el_label if el else label)
        elif svc_key in degraded:
            errors.append(label)
            partial_sources.append(source_code)

    recently_added: list[dict[str, Any]] = []
    if want_recent:
        for item in calendar["recently_added"][:12]:
            if not isinstance(item, dict):
                continue
            row: dict[str, Any] = {
                "title": item.get("title"),
                "media_type": item.get("media_type"),
                "year": item.get("year"),
            }
            if added := _format_unix_iso(item.get("added_at")):
                row["added_at"] = added
            recently_added.append(row)

    _show_keys = (
        "title", "episode_title", "season", "episode", "year",
        "media_type", "release_date", "has_file",
    )
    _movie_keys = ("title", "year", "media_type", "release_date", "has_file")
    upcoming: list[dict[str, Any]] = (
        [
            {k: u.get(k) for k in (_show_keys if u.get("media_type") == "show" else _movie_keys)}
            for u in calendar["upcoming"][:15]
        ]
        if want_upcoming
        else []
    )

    _max_whats_new_llm = 5

    def _compact_recent_item(row: dict[str, Any]) -> dict[str, Any]:
        compact: dict[str, Any] = {
            "title": _truncate_text(str(row.get("title") or ""), 80) or row.get("title")
        }
        if row.get("media_type"):
            compact["media_type"] = row["media_type"]
        if row.get("year") is not None:
            compact["year"] = row["year"]
        return compact

    def _compact_upcoming_item(row: dict[str, Any]) -> dict[str, Any]:
        compact: dict[str, Any] = {
            "title": _truncate_text(str(row.get("title") or ""), 80) or row.get("title")
        }
        if row.get("media_type"):
            compact["media_type"] = row["media_type"]
        if row.get("release_date"):
            compact["release_date"] = str(row["release_date"])[:10]
        if row.get("season") is not None:
            compact["season"] = row["season"]
        if row.get("episode") is not None:
            compact["episode"] = row["episode"]
        if row.get("has_file"):
            compact["has_file"] = True
        return compact

    out: dict[str, Any] = {"kind": clean_kind}
    if want_recent:
        out["recently_added_count"] = len(recently_added)
        out["recently_added"] = [
            _compact_recent_item(r) for r in recently_added[:_max_whats_new_llm]
        ]
        if len(recently_added) > _max_whats_new_llm:
            out["recently_added_truncated"] = True
    if want_upcoming:
        out["upcoming_count"] = len(upcoming)
        out["upcoming"] = [
            _compact_upcoming_item(u) for u in upcoming[:_max_whats_new_llm]
        ]
        if len(upcoming) > _max_whats_new_llm:
            out["upcoming_truncated"] = True
    deferred_errors: list[IntegrationError] = [*maintenance_errors, *breaker_errors]
    if requested_configured_count > 0 and len(deferred_errors) == requested_configured_count and not errors:
        if len(deferred_errors) == 1:
            raise deferred_errors[0]
        if maintenance_errors and not breaker_errors:
            return build_maintenance_tool_result("media", ctx.locale)
        max_retry = max(e.retry_after for e in breaker_errors)
        return build_circuit_breaker_tool_result("media", max_retry, ctx.locale)

    if errors:
        out["partial"] = f"Could not load {', '.join(errors)}."
        out["_options"] = [_escalate_option(ctx.locale)]
    if maintenance_labels:
        out["maintenance"] = True
        out["maintenance_note"] = _partial_maintenance_note(maintenance_labels, ctx.locale)
    if breaker_labels:
        max_retry = max(e.retry_after for e in breaker_errors)
        out["circuit_breaker_open"] = True
        out["retry_after"] = max_retry
        out["circuit_breaker_note"] = _partial_circuit_breaker_note(
            breaker_labels, max_retry, ctx.locale
        )
    out["_widgets"] = [
        {
            "kind": "whats_new",
            "filter": clean_kind,
            "recently_added": recently_added if want_recent else [],
            "upcoming": upcoming if want_upcoming else [],
            "partial": out.get("partial"),
            "partial_sources": partial_sources,
        }
    ]
    return out


GENERIC_DOWNLOAD_QUERIES = {
    "all",
    "active",
    "downloads",
    "download",
    "current",
    "everything",
    "all downloads",
    "active downloads",
    "current downloads",
    "λήψεις",
    "λήψη",
    "όλα",
    "ενεργά",
    "κατεβάσματα",
    "κατέβασμα",
}


def _stuck_fields(item: dict) -> dict:
    """The stuck verdict, in the shape the model should repeat back.

    `stuck_explanation` is deliberately a whole sentence rather than a code:
    the model has to render it in Greek or English, and a sentence survives
    that translation where "import_failed" does not.
    """
    if not item.get("stuck"):
        return {"stuck": False}

    fields = {
        "stuck": True,
        "stuck_reason": item.get("stuck_reason"),
        "stuck_explanation": item.get("stuck_message"),
        "needs_owner": bool(item.get("needs_owner")),
    }
    if (seconds := item.get("stuck_for_seconds")) and seconds >= 3600:
        fields["stuck_for"] = f"{int(seconds) // 3600}h"
    return fields


def _stuck_note(stuck: list[dict]) -> str:
    """Tell the model what to do about stuck items, not just that they exist."""
    titles = ", ".join((d.get("title") or d.get("name") or "?") for d in stuck[:3])
    needs_owner = any(d.get("needs_owner") for d in stuck)
    note = (
        f"{len(stuck)} download(s) are stuck and will not finish on their own: {titles}. "
        "Explain the reason in plain words, without technical terms like 'import', "
        "'Radarr', 'Sonarr', 'seeds' or 'torrent'."
    )
    if needs_owner:
        note += (
            f" The user cannot fix this themselves — offer to notify "
            f"{settings.owner_display_name}."
        )
    return note


def _clean_eta(value: Any) -> str | None:
    """Return None instead of literal 'unknown' or empty countdowns for widgets."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() == "unknown":
        return None
    return text


def _display_speed(value: Any, *, has_live_speed: bool) -> str | None:
    """Return a formatted speed, omitting synthetic '0 B/s' when no torrent client is configured."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    if not has_live_speed and text == "0 B/s":
        return None
    return text


def _download_widget_item(item: dict, *, has_live_speed: bool | None = None) -> dict[str, Any]:
    default_live_speed = qbittorrent.configured if has_live_speed is None else has_live_speed
    live_speed = bool(default_live_speed and item.get("has_live_speed", True))
    stuck_info = _stuck_fields(item)
    return {
        "title": item.get("title") or item.get("name") or "Unknown",
        "progress_percent": float(
            item.get("progress") if "progress" in item else item.get("progress_percent") or 0
        ),
        "speed": _display_speed(
            item.get("download_speed_human") or item.get("download_speed") or item.get("speed"),
            has_live_speed=live_speed,
        ),
        "eta": _clean_eta(item.get("eta_human") or item.get("eta")),
        "state": str(item.get("state") or "downloading"),
        "stuck": bool(stuck_info.get("stuck")),
        "stuck_reason": stuck_info.get("stuck_reason"),
        "stuck_explanation": stuck_info.get("stuck_explanation"),
        "needs_owner": bool(stuck_info.get("needs_owner")),
    }


def _stuck_download_options(
    locale: str, stuck: list[dict], user: User | None = None
) -> list[dict[str, str]]:
    el = locale == "el"
    first_title = str(stuck[0].get("title") or stuck[0].get("name") or "?")
    needs_owner = any(d.get("needs_owner") for d in stuck)
    opts: list[dict[str, str]] = []
    if needs_owner:
        opts.append(
            _escalate_option(
                locale,
                prompt=(
                    f"Ειδοποίησε τον {settings.owner_display_name} για την κολλημένη λήψη «{first_title}»."
                    if el
                    else f"Notify {settings.owner_display_name} about stuck download {first_title}."
                ),
            )
        )
    else:
        is_admin = user is not None and getattr(user, "role", None) == Role.ADMIN
        can_request = True if user is None else bool(getattr(user, "can_request", True))
        if (radarr.configured or sonarr.configured) and (is_admin or can_request):
            opts.append(
                _opt(
                    "Ψάξε ξανά" if el else "Search again",
                    prompt=(
                        f"Ψάξε ξανά το «{first_title}»."
                        if el
                        else f"Search again for {first_title}."
                    ),
                    intent="prompt",
                )
            )
    if pulsarr.configured:
        opts.append(
            _opt(
                "Τα αιτήματά μου" if el else "My requests",
                prompt="Δείξε μου τα αιτήματά μου." if el else "Show my requests.",
                intent="prompt",
            )
        )
    return opts


async def get_download_status(ctx: ToolContext, query: str | None = None) -> dict:
    """Current downloads, progress, speeds, ETA, and stuck status, filtered by user privacy."""
    el = ctx.locale == "el"
    from app.integrations.downloads import (
        download_monitoring_configured,
        find_user_download,
        get_filtered_download_telemetry,
    )

    if not download_monitoring_configured():
        return {"error": "Download monitoring is not configured on this server."}

    try:
        telemetry = await get_filtered_download_telemetry(ctx.user)
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("get_download_status failed: %s", exc)
        return {
            "error": "The download services are not responding right now.",
            "_options": [_escalate_option(ctx.locale)],
        }

    raw_degraded = telemetry.get("degraded")
    degraded: dict[str, str] = (
        {
            str(src).strip().lower(): sanitize_error_message(err_msg)
            for src, err_msg in raw_degraded.items()
            if str(src).strip()
        }
        if isinstance(raw_degraded, dict)
        else {}
    )
    raw_breakers = telemetry.get("circuit_breakers")
    circuit_breakers: dict[str, int] = (
        {
            str(src).strip().lower(): max(0, int(retry_after))
            for src, retry_after in raw_breakers.items()
            if str(src).strip()
        }
        if isinstance(raw_breakers, dict)
        else {}
    )
    maintenance_services = _extract_maintenance_services(telemetry)
    if not maintenance_services and telemetry.get("maintenance_services") is None:
        reason_lower = str(telemetry.get("reason") or "").lower()
        detected_maint: list[str] = []
        for svc_key, configured in (
            ("qbittorrent", qbittorrent.configured),
            ("radarr", radarr.configured),
            ("sonarr", sonarr.configured),
        ):
            if not configured:
                continue
            if is_service_in_maintenance(svc_key) or (
                f"{svc_key} is in maintenance mode" in reason_lower
            ):
                detected_maint.append(svc_key)
        maintenance_services = sorted(set(detected_maint))
    non_breaker_degraded = sorted(
        src for src in degraded if src not in circuit_breakers
    )

    def _append_note(target_payload: dict[str, Any], fragment: str) -> None:
        text = fragment.strip()
        if not text:
            return
        existing = str(target_payload.get("note") or "").strip()
        if not existing:
            target_payload["note"] = text
        elif text not in existing:
            target_payload["note"] = f"{existing} {text}"

    def _attach_partial_maintenance(target_payload: dict[str, Any]) -> None:
        if not maintenance_services:
            return
        labels = [_viewer_service_label(svc, ctx.locale) for svc in sorted(maintenance_services)]
        maint_note = _partial_maintenance_note(labels, ctx.locale)
        target_payload["maintenance"] = True
        target_payload["maintenance_services"] = list(maintenance_services)
        target_payload["maintenance_note"] = maint_note
        _append_note(target_payload, maint_note)

    def _attach_partial_breakers(target_payload: dict[str, Any]) -> None:
        if not circuit_breakers:
            return
        labels = [
            _viewer_service_label(svc, ctx.locale)
            for svc in sorted(circuit_breakers)
        ]
        max_retry = max(circuit_breakers.values())
        target_payload["circuit_breaker_open"] = True
        target_payload["retry_after"] = max_retry
        breaker_note = _partial_circuit_breaker_note(labels, max_retry, ctx.locale)
        target_payload["circuit_breaker_note"] = breaker_note
        _append_note(target_payload, breaker_note)

    def _attach_partial_degraded(target_payload: dict[str, Any]) -> None:
        if not non_breaker_degraded:
            return
        deg_note = _partial_degraded_note(non_breaker_degraded, ctx.locale)
        target_payload["degraded_note"] = deg_note
        _append_note(target_payload, deg_note)

    if telemetry.get("available") is False:
        if telemetry.get("maintenance"):
            service_name = (
                maintenance_services[0] if len(maintenance_services) == 1 else "downloads"
            )
            log.info("get_download_status skipped: download services in maintenance mode")
            out_maint = {
                "available": False,
                **build_maintenance_tool_result(service_name, ctx.locale),
            }
            if maintenance_services:
                out_maint["maintenance_services"] = list(maintenance_services)
            return out_maint
        if circuit_breakers and not non_breaker_degraded:
            service_name = (
                next(iter(circuit_breakers))
                if len(circuit_breakers) == 1
                else "downloads"
            )
            max_retry = max(circuit_breakers.values())
            log.info(
                "get_download_status skipped: %s circuit breaker open (retry in %ds)",
                service_name,
                max_retry,
            )
            cb_out: dict[str, Any] = {
                "available": False,
                **build_circuit_breaker_tool_result(service_name, max_retry, ctx.locale),
            }
            _attach_partial_maintenance(cb_out)
            return cb_out
        if degraded:
            log.info(
                "get_download_status unavailable (degraded=%s, maintenance=%s)",
                sorted(degraded),
                maintenance_services,
            )
        if non_breaker_degraded:
            deg_labels = [_viewer_service_label(svc, ctx.locale) for svc in non_breaker_degraded]
            joined_deg = _join_localized_labels(deg_labels, ctx.locale)
            plural_deg = _is_plural_service_list(non_breaker_degraded)
            if el:
                verb = "δεν ανταποκρίνονται" if plural_deg else "δεν ανταποκρίνεται"
                error_msg = (
                    f"Η κατάσταση λήψεων δεν είναι διαθέσιμη αυτή τη στιγμή επειδή "
                    f"{joined_deg} {verb}."
                )
            else:
                verb = "are" if plural_deg else "is"
                error_msg = (
                    f"Download status is currently unavailable because "
                    f"{joined_deg} {verb} not responding."
                )
        else:
            error_msg = (
                "Η κατάσταση λήψεων δεν είναι διαθέσιμη αυτή τη στιγμή επειδή οι υπηρεσίες λήψεων δεν ανταποκρίνονται."
                if el
                else "Download status is currently unavailable because the download services are not responding."
            )
        out_unavail: dict[str, Any] = {
            "error": error_msg,
            "available": False,
            "_options": [_escalate_option(ctx.locale)],
        }
        _attach_partial_maintenance(out_unavail)
        return out_unavail

    has_live_speed = (
        qbittorrent.configured
        and "qbittorrent" not in degraded
        and "qbittorrent" not in maintenance_services
    )
    downloads = telemetry.get("downloads", [])
    total_dl_speed = _display_speed(
        telemetry.get("total_download_speed_human"),
        has_live_speed=has_live_speed,
    )
    degraded_labels = [_viewer_service_label(svc, ctx.locale) for svc in non_breaker_degraded]
    degraded_sources_text = _join_localized_labels(degraded_labels, ctx.locale)

    clean_q = query.strip().lower() if query else ""
    if clean_q in GENERIC_DOWNLOAD_QUERIES:
        query = None

    if query and query.strip():
        match = await find_user_download(ctx.user, query, telemetry=telemetry)
        if match:
            clean_title = match.get("title") or match["name"]
            stuck_info = _stuck_fields(match)
            match_live_speed = bool(has_live_speed and match.get("has_live_speed", True))
            out: dict[str, Any] = {
                "found": True,
                "query": query,
                "title": clean_title,
                "progress_percent": match["progress"],
                "download_speed": _display_speed(
                    match.get("download_speed_human"),
                    has_live_speed=match_live_speed,
                ),
                "eta": _clean_eta(match.get("eta_human")),
                "state": match["state"],
                "total_download_speed": total_dl_speed,
                **stuck_info,
                "_widgets": [
                    {
                        "kind": "downloads",
                        "total_download_speed": total_dl_speed,
                        "items": [_download_widget_item(match, has_live_speed=match_live_speed)],
                    }
                ],
            }
            if stuck_info.get("stuck"):
                out["note"] = _stuck_note([match])
                stuck_options = _stuck_download_options(ctx.locale, [match], ctx.user)
                if stuck_options:
                    out["_options"] = stuck_options
            _attach_partial_degraded(out)
            _attach_partial_maintenance(out)
            _attach_partial_breakers(out)
            return out
        clean_missing_q = query.strip()
        if non_breaker_degraded:
            if el:
                verb = (
                    "δεν ανταποκρίνονται"
                    if _is_plural_service_list(non_breaker_degraded)
                    else "δεν ανταποκρίνεται"
                )
                missing_note = (
                    f"Δεν βρέθηκε ενεργή λήψη για «{clean_missing_q}», αλλά τα στοιχεία λήψεων "
                    f"είναι μερικώς μη διαθέσιμα ({degraded_sources_text} {verb} προσωρινά)."
                )
            else:
                missing_note = (
                    f"No download matching '{query}' was found, but download telemetry is "
                    f"partially degraded ({degraded_sources_text} unavailable)."
                )
        elif maintenance_services or circuit_breakers:
            missing_note = (
                f"Δεν βρέθηκε ενεργή λήψη που να ταιριάζει με «{clean_missing_q}» στις διαθέσιμες υπηρεσίες."
                if el
                else f"No download matching '{query}' was found in the available services."
            )
        else:
            missing_note = f"No download matching '{query}' was found for your requests."
        missing_options = [
            _opt(
                f"Έλεγχος «{clean_missing_q}»" if el else f"Check {clean_missing_q}",
                prompt=(
                    f"Υπάρχει το «{clean_missing_q}» στον server;"
                    if el
                    else f"Is {clean_missing_q} on the server?"
                ),
                intent="prompt",
            ),
        ]
        if pulsarr.configured:
            missing_options.append(
                _opt(
                    "Τα αιτήματά μου" if el else "My requests",
                    prompt="Δείξε μου τα αιτήματά μου." if el else "Show my requests.",
                    intent="prompt",
                )
            )
        out_missing: dict[str, Any] = {
            "found": False,
            "query": query,
            "active_downloads_count": len(downloads),
            "active_downloads": [d.get("title") or d["name"] for d in downloads[:5]],
            "total_download_speed": total_dl_speed,
            "note": missing_note,
            "_options": missing_options,
        }
        _attach_partial_maintenance(out_missing)
        _attach_partial_breakers(out_missing)
        if downloads:
            out_missing["_widgets"] = [
                {
                    "kind": "downloads",
                    "total_download_speed": total_dl_speed,
                    "items": [
                        _download_widget_item(
                            d,
                            has_live_speed=bool(has_live_speed and d.get("has_live_speed", True)),
                        )
                        for d in downloads
                    ],
                }
            ]
        return out_missing

    if not downloads:
        if non_breaker_degraded:
            if el:
                verb = (
                    "δεν ανταποκρίνονται"
                    if _is_plural_service_list(non_breaker_degraded)
                    else "δεν ανταποκρίνεται"
                )
                empty_note = (
                    f"Τα στοιχεία λήψεων είναι μερικώς μη διαθέσιμα ({degraded_sources_text} "
                    f"{verb} προσωρινά), οπότε οι ενεργές λήψεις ενδέχεται να είναι ελλιπείς."
                )
            else:
                empty_note = (
                    f"Download telemetry is partially degraded ({degraded_sources_text} unavailable), "
                    "so active downloads may be incomplete."
                )
        elif maintenance_services or circuit_breakers:
            empty_note = (
                "Δεν βρέθηκαν ενεργές λήψεις στις διαθέσιμες υπηρεσίες αυτή τη στιγμή, "
                "αλλά τα αποτελέσματα ενδέχεται να είναι ελλιπή."
                if el
                else (
                    "No active downloads were found in the available services right now, "
                    "though results may be incomplete."
                )
            )
        elif getattr(ctx.user, "role", None) != Role.ADMIN:
            empty_note = "You have no active downloads in progress right now."
        else:
            empty_note = "There are no active downloads in progress right now."
        out_empty: dict[str, Any] = {
            "active_downloads": [],
            "count": 0,
            "total_download_speed": total_dl_speed if not has_live_speed else (total_dl_speed or "0 B/s"),
            "note": empty_note,
        }
        _attach_partial_maintenance(out_empty)
        _attach_partial_breakers(out_empty)
        return out_empty

    stuck = [d for d in downloads if d.get("stuck")]
    _max_non_stuck = 5
    llm_downloads: list[dict[str, Any]] = []
    non_stuck_included = 0
    for d in downloads:
        if d.get("stuck"):
            llm_downloads.append(d)
        elif non_stuck_included < _max_non_stuck:
            llm_downloads.append(d)
            non_stuck_included += 1

    payload: dict[str, Any] = {
        "active_downloads": [
            {
                "name": d.get("title") or d["name"],
                "progress_percent": d["progress"],
                "download_speed": _display_speed(
                    d.get("download_speed_human"),
                    has_live_speed=bool(has_live_speed and d.get("has_live_speed", True)),
                ),
                "eta": _clean_eta(d.get("eta_human")),
                "state": d["state"],
                **_stuck_fields(d),
            }
            for d in llm_downloads
        ],
        "count": len(downloads),
        "stuck_count": len(stuck),
        "total_download_speed": total_dl_speed,
        "_widgets": [
            {
                "kind": "downloads",
                "total_download_speed": total_dl_speed,
                "items": [
                    _download_widget_item(
                        d,
                        has_live_speed=bool(has_live_speed and d.get("has_live_speed", True)),
                    )
                    for d in downloads
                ],
            }
        ],
    }
    if len(downloads) > len(llm_downloads):
        payload["omitted_active_count"] = len(downloads) - len(llm_downloads)
    if stuck:
        payload["note"] = _stuck_note(stuck)
        stuck_options = _stuck_download_options(ctx.locale, stuck, ctx.user)
        if stuck_options:
            payload["_options"] = stuck_options
    _attach_partial_degraded(payload)
    _attach_partial_maintenance(payload)
    _attach_partial_breakers(payload)
    return payload


async def get_playback_logs(ctx: ToolContext) -> dict:
    """Recent Plex server log lines relevant to this user's playback.

    The log is server-wide, so the filtering in `log_analysis` is not a nicety:
    it is what makes this tool safe to expose to someone who is not the owner.
    Lines naming another user are dropped, and IPs, tokens, emails and file
    paths are redacted from whatever survives.
    """
    if not plex.configured:
        return {"error": "Direct server access is not configured."}

    is_admin = getattr(ctx.user, "role", None) == Role.ADMIN
    own: list[str] = [ctx.user.username] if ctx.user.username else []
    own_lower: set[str] = {ctx.user.username.strip().lower()} if ctx.user.username else set()
    watching: str | None = None

    tautulli_configured = tautulli.configured
    want_sessions = bool(tautulli_configured and ctx.user.tautulli_user_id)
    want_users = bool(not is_admin and tautulli_configured)

    tasks: list[tuple[str, Any]] = [("plex", plex.get_server_log())]
    if want_sessions:
        tasks.append(("sessions", tautulli.get_user_sessions(ctx.user.tautulli_user_id)))
    if want_users:
        tasks.append(("users", tautulli.get_users()))

    raw_outcomes = await asyncio.gather(
        *(coro for _, coro in tasks), return_exceptions=True
    )
    outcomes = dict(zip((name for name, _ in tasks), raw_outcomes))

    plex_res = outcomes["plex"]
    if isinstance(plex_res, TRANSIENT_SERVICE_ERRORS):
        raise plex_res
    if isinstance(plex_res, IntegrationError):
        log.warning("get_playback_logs failed: %s", plex_res)
        return {
            "error": "The server logs are not reachable right now.",
            "_options": [_escalate_option(ctx.locale)],
        }
    if isinstance(plex_res, BaseException):
        raise plex_res
    raw = plex_res

    # A user's own markers: their name, the player they are on, and the title
    # they are watching. Without these almost nothing is attributable to them.
    if want_sessions:
        sessions_res = outcomes["sessions"]
        if isinstance(sessions_res, IntegrationError):
            sessions: list[dict] = []
        elif isinstance(sessions_res, BaseException):
            raise sessions_res
        else:
            sessions = sessions_res
        for session in sessions:
            watching = watching or session.get("title")
            own.extend(
                str(v)
                for v in (
                    session.get("title"),
                    session.get("player"),
                    session.get("product"),
                    session.get("session_key"),
                )
                if v
            )

    foreign_markers: list[str] = []
    if not is_admin:
        seen_foreign: set[str] = set()

        def _add_foreign(raw_name: str | None) -> None:
            if not raw_name:
                return
            clean = str(raw_name).strip()
            low = clean.lower()
            if len(clean) > 1 and low not in own_lower and low not in seen_foreign:
                seen_foreign.add(low)
                foreign_markers.append(clean)

        tautulli_users: list[dict] = []
        if want_users:
            users_res = outcomes["users"]
            if isinstance(users_res, IntegrationError):
                tautulli_users = []
            elif isinstance(users_res, BaseException):
                raise users_res
            else:
                tautulli_users = users_res

        for tu in tautulli_users:
            if not isinstance(tu, dict):
                continue
            if ctx.user.tautulli_user_id and str(tu.get("user_id") or "") == str(ctx.user.tautulli_user_id):
                for key in ("username", "friendly_name"):
                    if val := tu.get(key):
                        clean_val = str(val).strip()
                        if clean_val:
                            own_lower.add(clean_val.lower())
                            own.append(clean_val)

        with ctx.db_session() as s:
            usernames = s.exec(select(User.username)).all()
        for row in usernames:
            _add_foreign(row[0] if isinstance(row, tuple) else row)

        for tu in tautulli_users:
            if not isinstance(tu, dict):
                continue
            if ctx.user.tautulli_user_id and str(tu.get("user_id") or "") == str(ctx.user.tautulli_user_id):
                continue
            for key in ("username", "friendly_name"):
                _add_foreign(tu.get(key))

    report = await asyncio.to_thread(
        extract_relevant_lines,
        raw,
        own_markers=[m for m in own if len(m) > 2],
        foreign_markers=foreign_markers,
        admin_unfiltered=is_admin,
    )

    if not report["lines"]:
        return {
            "lines": [],
            "note": (
                "No relevant log activity in the last 30 minutes. Either the "
                "problem is not happening right now, or it leaves no trace in "
                "the server log. Ask them to reproduce it and try again."
            ),
            "_options": [_escalate_option(ctx.locale)],
        }

    raw_lines = report["lines"]
    _max_log_lines = 10
    _max_log_line_chars = 140
    _max_log_total_chars = 950
    compact_lines: list[str] = []
    used_chars = 0
    clipped = False
    for line in raw_lines[:_max_log_lines]:
        trimmed = _truncate_text(str(line), _max_log_line_chars) or ""
        if used_chars + len(trimmed) > _max_log_total_chars and compact_lines:
            clipped = True
            break
        compact_lines.append(trimmed)
        used_chars += len(trimmed)
    if len(raw_lines) > len(compact_lines):
        clipped = True

    out: dict[str, Any] = {
        "lines": compact_lines,
        "watching": _truncate_text(str(watching), 80) if watching else None,
        "truncated": bool(report["truncated"] or clipped),
        "_options": _troubleshoot_options(ctx.locale),
    }
    if len(raw_lines) > len(compact_lines):
        out["lines_total"] = len(raw_lines)
    if is_admin:
        out["reading_note"] = (
            "Admin diagnostics mode: you may reference exact errors, codecs, bitrates, "
            "and affected users or paths directly."
        )
    else:
        out["privacy_note"] = (
            "These lines are filtered to this user and to server-level errors, "
            "with addresses and file paths removed. Do not speculate about "
            "other users from them."
        )
        out["reading_note"] = (
            "Explain what these mean in plain language. Never quote a raw log "
            "line to the user and never use words like transcode, bitrate or "
            "codec in your reply."
        )
    return out


def _compact_watchlist_for_model(items: list[dict], *, limit: int = 15) -> list[dict[str, Any]]:
    return [
        {
            k: v
            for k, v in {
                "title": _truncate_text(str(item.get("title")), 40) if item.get("title") else None,
                "year": item.get("year"),
                "media_type": item.get("media_type"),
                "status": item.get("status"),
                "on_server": item.get("on_server"),
                "is_complete": item.get("is_complete"),
                "progress": item.get("progress"),
                "download_speed": item.get("download_speed"),
                "eta": item.get("eta"),
                "stuck_reason": item.get("stuck_reason"),
                "stuck_explanation": (
                    _truncate_text(str(item.get("stuck_explanation")), 40)
                    if item.get("stuck_explanation")
                    else None
                ),
                "needs_owner": item.get("needs_owner") if item.get("needs_owner") else None,
            }.items()
            if v is not None
        }
        for item in items[:limit]
    ]


async def _fetch_plex_watchlist_fallback(
    ctx: ToolContext,
    token: str | None,
    *,
    telemetry_state: dict[str, Any] | None = None,
) -> list[dict]:
    """Fetch and enrich Plex Watchlist items when Pulsarr is unavailable or unlinked."""
    if not token:
        return []
    try:
        watchlist_fallback = await plex_discover.get_watchlist(token)
    except TRANSIENT_SERVICE_ERRORS as wl_exc:
        log.info(
            "Plex watchlist fallback skipped for %s: %s",
            ctx.user.username,
            wl_exc.public_message,
        )
        return []
    except IntegrationError:
        return []
    if not watchlist_fallback:
        return []
    return await _call_enrich_watchlist(
        watchlist_fallback,
        user=ctx.user,
        telemetry_state=telemetry_state,
    )


async def _resolve_quota_watchlist(
    ctx: ToolContext,
    limit_summary: dict[str, Any] | None,
    *,
    token: str | None = None,
    focus_media_type: str | None = None,
    telemetry_state: dict[str, Any] | None = None,
) -> tuple[list[dict], dict[str, Any]]:
    """Resolve, enrich, and package quota watchlist items with Plex fallback."""
    raw_watchlist = list((limit_summary or {}).get("watchlist_items") or [])
    if raw_watchlist:
        enriched_items = await _call_enrich_watchlist(
            raw_watchlist,
            user=ctx.user,
            telemetry_state=telemetry_state,
        )
    else:
        resolved_token = token if token is not None else ctx.plex_token()
        enriched_items = await _fetch_plex_watchlist_fallback(
            ctx,
            resolved_token,
            telemetry_state=telemetry_state,
        )
    widget = _build_quota_watchlist_widget(
        limit_summary,
        enriched_items,
        focus_media_type=focus_media_type,
    )
    return enriched_items, widget


async def _build_pulsarr_watchlist_fallback(
    ctx: ToolContext,
    token: str | None,
    *,
    exc: BaseException,
    sanitized_error: str | None = None,
    limit_summary: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Build degraded quota_watchlist payload from Plex Watchlist when Pulsarr fails."""
    enriched = await _fetch_plex_watchlist_fallback(ctx, token)
    if not enriched:
        return None

    el = ctx.locale == "el"
    degraded_reason = (
        sanitized_error if sanitized_error is not None else sanitize_error_message(exc)
    )
    out: dict[str, Any] = {
        "requests": [],
        "watchlist": _compact_watchlist_for_model(enriched),
        "_widgets": [_build_quota_watchlist_widget(limit_summary, enriched)],
        "degraded": {"pulsarr": degraded_reason},
    }
    if isinstance(exc, CircuitBreakerOpenError):
        retry_s = max(0, int(exc.retry_after))
        out["circuit_breaker_open"] = True
        out["retry_after"] = retry_s
        out["note"] = (
            f"{_partial_circuit_breaker_note(['το σύστημα αιτημάτων' if el else 'the request system'], retry_s, ctx.locale)} "
            "Their Plex watchlist items are shown in the interactive card below."
        )
    else:
        out["note"] = (
            "The request system is temporarily unavailable, so request status "
            "and quota details could not be loaded. Their Plex watchlist items "
            "are shown in the interactive card below; inform the user that the "
            "request system is temporarily unavailable."
        )
    if len(enriched) > 15:
        out["watchlist_total"] = len(enriched)
    return out


def _build_pulsarr_unavailable_error(sanitized_error: str) -> dict[str, Any]:
    """Build structured degraded error payload when Pulsarr fails and no watchlist loads."""
    return {
        "error": "The request system is not responding right now.",
        "degraded": {"pulsarr": sanitized_error},
        "note": (
            "The request system is temporarily unavailable, so request status "
            "and quota details could not be loaded. Inform the user that the "
            "request system is temporarily unavailable."
        ),
    }


async def get_my_requests(ctx: ToolContext) -> dict:
    el = ctx.locale == "el"
    if not pulsarr.configured:
        return {"error": "The request system is not configured on this server."}

    token = ctx.plex_token()
    try:
        if ctx.session is None and ctx.session_factory is not None:
            pid = await ensure_pulsarr_user_id(
                ctx.user,
                None,
                session_factory=ctx.db_session,
                raise_on_error=True,
            )
        else:
            pid = await ensure_pulsarr_user_id(
                ctx.user,
                ctx.session,
                raise_on_error=True,
            )
    except ServiceMaintenanceError:
        raise
    except CircuitBreakerOpenError as exc:
        log.info(
            "Pulsarr user lookup skipped for %s: circuit breaker open (retry in %ds)",
            ctx.user.username,
            exc.retry_after,
        )
        fallback = await _build_pulsarr_watchlist_fallback(ctx, token, exc=exc)
        if fallback is not None:
            return fallback
        raise
    except Exception as exc:  # noqa: BLE001
        sanitized_lookup_err = sanitize_error_message(exc)
        log.warning("Pulsarr user lookup failed for %s: %s", ctx.user.username, sanitized_lookup_err)
        fallback = await _build_pulsarr_watchlist_fallback(
            ctx,
            token,
            exc=exc,
            sanitized_error=sanitized_lookup_err,
        )
        if fallback is not None:
            return fallback
        return _build_pulsarr_unavailable_error(sanitized_lookup_err)

    if not pid:
        enriched = await _fetch_plex_watchlist_fallback(ctx, token)
        if enriched:
            out_fb: dict[str, Any] = {
                "requests": [],
                "watchlist": _compact_watchlist_for_model(enriched),
                "_widgets": [_build_quota_watchlist_widget(None, enriched)],
                "note": (
                    "This user is not yet linked to the quota system, but their Plex "
                    "watchlist items are shown in the interactive card below."
                ),
            }
            if len(enriched) > 15:
                out_fb["watchlist_total"] = len(enriched)
            return out_fb
        return {
            "requests": [],
            "note": (
                "This user is not yet known to the request system. That usually "
                "resolves itself once they have requested something for the first "
                "time."
            ),
        }

    req_res, limit_res = await asyncio.gather(
        pulsarr.get_user_requests_with_status(pid),
        pulsarr.get_user_limit_summary(pid),
        return_exceptions=True,
    )
    limit_summary: dict[str, Any] | None = (
        limit_res if isinstance(limit_res, dict) else None
    )
    if isinstance(req_res, ServiceMaintenanceError):
        raise req_res
    if isinstance(req_res, CircuitBreakerOpenError):
        log.info(
            "Pulsarr requests skipped for %s: circuit breaker open (retry in %ds)",
            ctx.user.username,
            req_res.retry_after,
        )
        fallback = await _build_pulsarr_watchlist_fallback(
            ctx,
            token,
            exc=req_res,
            limit_summary=limit_summary,
        )
        if fallback is not None:
            return fallback
        raise req_res
    if isinstance(req_res, IntegrationError):
        sanitized_req_err = sanitize_error_message(req_res)
        log.warning("Pulsarr requests failed: %s", sanitized_req_err)
        fallback = await _build_pulsarr_watchlist_fallback(
            ctx,
            token,
            exc=req_res,
            sanitized_error=sanitized_req_err,
            limit_summary=limit_summary,
        )
        if fallback is not None:
            return fallback
        return _build_pulsarr_unavailable_error(sanitized_req_err)
    if isinstance(req_res, Exception):
        sanitized_req_err = sanitize_error_message(req_res)
        log.warning("Pulsarr requests failed unexpectedly: %s", sanitized_req_err)
        fallback = await _build_pulsarr_watchlist_fallback(
            ctx,
            token,
            exc=req_res,
            sanitized_error=sanitized_req_err,
            limit_summary=limit_summary,
        )
        if fallback is not None:
            return fallback
        return _build_pulsarr_unavailable_error(sanitized_req_err)

    if isinstance(req_res, dict):
        req_items = req_res.get("items") if isinstance(req_res.get("items"), list) else []
        req_degraded = bool(req_res.get("degraded"))
        req_degraded_reason = req_res.get("degraded_reason")
    else:
        req_items = req_res if isinstance(req_res, list) else []
        req_degraded = False
        req_degraded_reason = None

    degraded: dict[str, str] = {}
    limit_maintenance = False
    limit_breaker: CircuitBreakerOpenError | None = None
    if req_degraded:
        sanitized_req_err = sanitize_error_message(
            req_degraded_reason or "Pulsarr request data is partially unavailable"
        )
        degraded["pulsarr"] = sanitized_req_err
    if isinstance(limit_res, ServiceMaintenanceError):
        limit_maintenance = True
        degraded.setdefault("pulsarr", sanitize_error_message(limit_res))
        log.info("Pulsarr limit summary skipped for %s: service in maintenance mode", pid)
    elif isinstance(limit_res, CircuitBreakerOpenError):
        limit_breaker = limit_res
        degraded.setdefault("pulsarr", sanitize_error_message(limit_res))
        log.info(
            "Pulsarr limit summary skipped for %s: circuit breaker open (retry in %ds)",
            pid,
            limit_res.retry_after,
        )
    elif isinstance(limit_res, Exception):
        sanitized_limit_err = sanitize_error_message(limit_res)
        degraded.setdefault("pulsarr", sanitized_limit_err)
        log.warning("Pulsarr limit summary failed for %s: %s", pid, sanitized_limit_err)
    elif isinstance(limit_summary, dict) and limit_summary.get("degraded"):
        sanitized_partial_err = sanitize_error_message(
            limit_summary.get("degraded_reason") or "Pulsarr quota data is partially unavailable"
        )
        degraded.setdefault("pulsarr", sanitized_partial_err)
        log.warning("Partial Pulsarr limit summary failure for %s: %s", pid, sanitized_partial_err)

    telemetry_state: dict[str, Any] = {}
    enriched_items, widget = await _resolve_quota_watchlist(
        ctx,
        limit_summary,
        token=token,
        telemetry_state=telemetry_state,
    )

    any_exceeded = bool((limit_summary or {}).get("any_exceeded"))
    if any_exceeded:
        note = (
            "The user has reached their request limit. Explain their remaining/used "
            "allowance and reset date (if available), and tell them to watch their "
            "existing watchlisted items or remove items they no longer want using the "
            "interactive watchlist card below (or ask to remove one with remove_from_watchlist)."
        )
    else:
        note = (
            "An interactive quota & watchlist card is shown below. Summarize their "
            "status concisely in 1-2 short sentences without repeating every item."
        )

    if degraded:
        if limit_summary is None:
            if limit_maintenance:
                note = (
                    "Quota details are temporarily unavailable due to planned maintenance. "
                    "Summarize their requests and watchlist concisely, mention this plainly as "
                    "planned maintenance (not an outage), and do NOT offer to notify the server owner."
                )
            elif limit_breaker is not None:
                note = (
                    f"{_partial_circuit_breaker_note(['το σύστημα αιτημάτων' if el else 'the request system'], limit_breaker.retry_after, ctx.locale)} "
                    "Summarize their requests and watchlist concisely and let them know quota "
                    "details will be available again shortly."
                )
            else:
                note = (
                    "Quota details are currently unavailable because the request system is "
                    "degraded. Summarize their requests and watchlist concisely and let them "
                    "know quota details could not be loaded right now."
                )
        elif req_degraded and not (isinstance(limit_summary, dict) and limit_summary.get("degraded")):
            note = (
                f"{note} Some pending requests or watchlist items may be incomplete because part of "
                "the request system is currently degraded; warn the user that some items could not be loaded."
            )
        elif req_degraded:
            note = (
                f"{note} Some requests and quota details may be incomplete because part of the "
                "request system is currently degraded; warn the user that some items could not be loaded."
            )
        else:
            note = (
                f"{note} Quota or held status may be incomplete because part of the request "
                "system is currently degraded; warn the user that some quota details could not be loaded."
            )

    telemetry_maint_services = _extract_maintenance_services(telemetry_state)
    telemetry_maint_labels = [
        _viewer_service_label(svc, ctx.locale) for svc in telemetry_maint_services
    ]
    telemetry_maint_note: str | None = None
    if telemetry_state.get("degraded"):
        for src, err_msg in telemetry_state["degraded"].items():
            degraded.setdefault(str(src), err_msg)
    if telemetry_state.get("unavailable"):
        if telemetry_state.get("maintenance") and not telemetry_state.get("degraded"):
            labels = telemetry_maint_labels or [_viewer_service_label("downloads", ctx.locale)]
            telemetry_maint_note = _partial_maintenance_note(labels, ctx.locale)
            if el:
                note = (
                    f"{note} Τα ζωντανά στοιχεία λήψεων δεν είναι προσωρινά διαθέσιμα λόγω "
                    f"προγραμματισμένης συντήρησης. {telemetry_maint_note}"
                )
            else:
                note = (
                    f"{note} Live download telemetry is temporarily unavailable due to planned "
                    f"maintenance (not an outage). {telemetry_maint_note}"
                )
        else:
            if not telemetry_state.get("degraded"):
                degraded.setdefault(
                    "downloads",
                    str(telemetry_state.get("reason") or "Download telemetry unavailable"),
                )
            if el:
                note = (
                    f"{note} Τα ζωντανά στοιχεία λήψεων δεν είναι διαθέσιμα αυτή τη στιγμή, "
                    "οπότε η πρόοδος λήψης και το ETA δεν μπόρεσαν να φορτωθούν."
                )
            else:
                note = (
                    f"{note} Live download telemetry is temporarily unavailable right now, so "
                    "active download progress and ETA could not be loaded."
                )
            if telemetry_maint_labels:
                telemetry_maint_note = _partial_maintenance_note(telemetry_maint_labels, ctx.locale)
                note = f"{note} {telemetry_maint_note}"
    else:
        if telemetry_state.get("degraded"):
            if el:
                note = (
                    f"{note} Τα ζωντανά στοιχεία λήψεων είναι μερικώς μη διαθέσιμα αυτή τη στιγμή, "
                    "οπότε ορισμένες λεπτομέρειες προόδου λήψης ή ETA ενδέχεται να είναι ελλιπείς."
                )
            else:
                note = (
                    f"{note} Live download telemetry is partially unavailable right now, so some "
                    "active download progress or ETA details may be incomplete."
                )
        if telemetry_state.get("maintenance") or telemetry_maint_labels:
            labels = telemetry_maint_labels or [_viewer_service_label("downloads", ctx.locale)]
            telemetry_maint_note = _partial_maintenance_note(labels, ctx.locale)
            if el:
                note = (
                    f"{note} Τα ζωντανά στοιχεία λήψεων είναι μερικώς μη διαθέσιμα λόγω "
                    f"προγραμματισμένης συντήρησης. {telemetry_maint_note}"
                )
            else:
                note = (
                    f"{note} Live download details are partially unavailable due to planned "
                    f"maintenance (not an outage). {telemetry_maint_note}"
                )

    _max_requests_llm = 3
    _max_watchlist_llm = 3 if req_items else 15
    compact_requests = [
        {
            k: v
            for k, v in {
                "title": _truncate_text(str(r.get("title")), 40) if r.get("title") else None,
                "media_type": r.get("media_type"),
                "status": r.get("status"),
                "reason": _truncate_text(str(r.get("reason")), 30) if r.get("reason") else None,
                "notes": _truncate_text(str(r.get("notes")), 30) if r.get("notes") else None,
                "expires_at": r.get("expires_at"),
            }.items()
            if v is not None
        }
        for r in req_items[:_max_requests_llm]
        if isinstance(r, dict)
    ]
    compact_quota = (
        {"note": "Quota details are temporarily unavailable."}
        if limit_summary is None and degraded
        else _compact_quota(limit_summary)
    )

    out_req: dict[str, Any] = {
        "requests": compact_requests,
        "quota": compact_quota,
        "watchlist": _compact_watchlist_for_model(enriched_items, limit=_max_watchlist_llm),
        "_widgets": [widget],
        "note": note,
    }
    if degraded:
        out_req["degraded"] = degraded
    if telemetry_maint_note is not None:
        out_req["maintenance"] = True
        out_req["maintenance_note"] = telemetry_maint_note
    if limit_breaker is not None:
        out_req["circuit_breaker_open"] = True
        out_req["retry_after"] = max(0, int(limit_breaker.retry_after))
    if len(req_items) > _max_requests_llm:
        out_req["requests_total"] = len(req_items)
    if len(enriched_items) > _max_watchlist_llm:
        out_req["watchlist_total"] = len(enriched_items)

    if any_exceeded:
        limit_opts: list[dict[str, str]] = []
        removable = next((i for i in enriched_items if _is_removable_completed_item(i)), None)
        if removable:
            r_title = str(removable["title"])
            limit_opts.append(
                _opt(
                    f"Αφαίρεση «{r_title}»" if el else f"Remove {r_title}",
                    prompt=(
                        f"Αφαίρεσε το «{r_title}» από τη watchlist μου."
                        if el
                        else f"Remove {r_title} from my watchlist."
                    ),
                    intent="prompt",
                )
            )
        limit_opts.append(
            _opt(
                "Οδηγός Watchlist" if el else "Watchlist guide",
                prompt=(
                    "Πώς λειτουργεί η watchlist και τα όρια αιτημάτων;"
                    if el
                    else "How do watchlist requests and limits work?"
                ),
                intent="prompt",
            )
        )
        limit_opts.append(
            _escalate_option(
                ctx.locale,
                prompt=(
                    f"Ειδοποίησε τον {settings.owner_display_name} για το όριο αιτημάτων μου."
                    if el
                    else f"Notify {settings.owner_display_name} about my request limit."
                ),
            )
        )
        out_req["_options"] = limit_opts
    return out_req


def _build_guide_payload(
    guide: Any,
    *,
    query: str | None = None,
    section: str | None = None,
) -> dict[str, Any]:
    from app.guides import match_guide_sections

    base: dict[str, Any] = {
        "id": guide.id,
        "title": guide.title,
        "locale": guide.locale,
    }

    clean_section = (section or "").strip()
    if clean_section:
        matched_sec = guide.find_section(clean_section)
        if matched_sec is not None:
            other_headings = [
                s.heading for s in guide.sections if s.slug != matched_sec.slug
            ]
            return {
                **base,
                "content": matched_sec.content,
                "available_sections": other_headings,
            }

    clean_query = (query or "").strip()
    if clean_query:
        matched_sections = match_guide_sections(guide, clean_query)
        if matched_sections:
            matched_slugs = {s.slug for s in matched_sections}
            other_headings = [
                s.heading for s in guide.sections if s.slug not in matched_slugs
            ]
            return {
                **base,
                "content": "\n\n".join(s.content for s in matched_sections),
                "available_sections": other_headings,
            }

    return {
        **base,
        "content": guide.body,
    }


async def search_guides(
    ctx: ToolContext,
    query: str | None = None,
    guide_id: str | None = None,
    section: str | None = None,
) -> dict:
    from app.guides import get_guide, list_guides, load_guides

    primary_locale = (ctx.locale or settings.default_locale or "el").strip().lower()
    note_follow = "Follow these steps as written. Do not invent extra steps or menu names."

    clean_guide_id = (guide_id or "").strip()
    clean_query = (query or "").strip()
    clean_section = (section or "").strip()

    if clean_guide_id:
        direct = get_guide(clean_guide_id, primary_locale)
        if direct is not None:
            return {
                "guides": [
                    _build_guide_payload(
                        direct,
                        query=clean_query or None,
                        section=clean_section or None,
                    )
                ],
                "note": note_follow,
            }

    if not clean_query and clean_section:
        all_locales = sorted({g.locale for g in load_guides().values()} | {"el", "en"})
        ordered_locales = [primary_locale] + [
            loc for loc in all_locales if loc != primary_locale
        ]
        for loc in ordered_locales:
            for g in list_guides(loc):
                matched_sec = g.find_section(clean_section)
                if matched_sec is not None:
                    target = get_guide(g.id, primary_locale) or g
                    # If the section matched in the alternate locale, map by index
                    # when the section layout is 1-to-1; otherwise use the matched doc.
                    if target.locale != g.locale:
                        sec_idx = next(
                            (i for i, s in enumerate(g.sections) if s.slug == matched_sec.slug),
                            None,
                        )
                        if sec_idx is not None and len(target.sections) == len(g.sections):
                            target_sec = target.sections[sec_idx]
                            entry = _build_guide_payload(target, section=target_sec.heading)
                        else:
                            entry = _build_guide_payload(g, section=matched_sec.heading)
                    else:
                        entry = _build_guide_payload(target, section=matched_sec.heading)
                    return {
                        "guides": [entry],
                        "note": note_follow,
                    }

    if not clean_query:
        return {
            "guides": [],
            "note": (
                "No tutorial covers this. Answer from the other tools if you can, "
                "or offer to contact the owner."
            ),
            "_options": [_escalate_option(ctx.locale)],
        }

    all_locales = sorted({g.locale for g in load_guides().values()} | {"el", "en"})
    ordered_locales = [primary_locale] + [loc for loc in all_locales if loc != primary_locale]

    matches: list[Any] = []
    seen_ids: set[str] = set()
    for loc in ordered_locales:
        for g in search_guide_docs(clean_query, loc, limit=3):
            if g.id in seen_ids:
                continue
            seen_ids.add(g.id)
            matches.append(get_guide(g.id, primary_locale) or g)
            if len(matches) >= 3:
                break
        if len(matches) >= 3:
            break

    if not matches:
        return {
            "guides": [],
            "note": (
                "No tutorial covers this. Answer from the other tools if you can, "
                "or offer to contact the owner."
            ),
            "_options": [_escalate_option(ctx.locale)],
        }

    top = matches[0]
    guide_entries: list[dict[str, Any]] = [
        _build_guide_payload(
            top,
            query=clean_query or None,
            section=clean_section or None,
        )
    ]
    for secondary in matches[1:]:
        guide_entries.append(
            {"id": secondary.id, "title": secondary.title, "summary": secondary.summary}
        )
    return {
        "guides": guide_entries,
        "note": note_follow,
    }


_SUBTITLES_OFF = {
    "error": (
        "Subtitle requests are not set up on this server. Answer from the "
        "subtitles guide (search_guides) instead."
    )
}


def _subtitle_error(exc: OmnisubError, locale: str = "en") -> dict:
    if exc.code == "maintenance" or isinstance(exc, ServiceMaintenanceError):
        log.info("Subtitle service in maintenance mode: %s", exc)
        return {
            "maintenance": True,
            "error": subtitles.error_message("maintenance", locale),
            "note": MAINTENANCE_MODEL_NOTE,
        }
    if isinstance(exc, CircuitBreakerOpenError):
        log.info(
            "Subtitle service circuit breaker open (retry in %ds): %s",
            exc.retry_after,
            exc,
        )
        return build_circuit_breaker_tool_result(exc.service, exc.retry_after, locale)
    if exc.code == "unreachable":
        return {"error": "The subtitle service is not responding right now."}
    if exc.code == "unauthorized":
        return {
            "error": (
                "The subtitle service rejected authentication (invalid or missing API key). "
                "Do not retry; explain that subtitles are temporarily unavailable due to server "
                "configuration and offer to notify the owner."
            )
        }
    if exc.code == "not_in_library":
        return {
            "found": False,
            "note": (
                "The subtitle service does not see this title in its library index yet. "
                "Do NOT call check_subtitles, check_media, or request_subtitles again for this title; "
                "explain plainly and offer to notify the owner if it was recently added."
            ),
        }
    log.warning("Subtitle service error: %s", exc)
    return {"error": "The subtitle service could not answer that right now."}


_MAX_SUBTITLE_EPISODE_SAMPLE = 6


def _summarize_subtitle_rows(
    rows: list[dict[str, Any]],
    *,
    max_sample: int = _MAX_SUBTITLE_EPISODE_SAMPLE,
) -> dict[str, Any]:
    """Compute subtitle episode counts, distinct reasons, and a prioritized capped sample."""
    available_count = sum(1 for r in rows if r.get("status") == "available")
    requestable_count = sum(1 for r in rows if r.get("status") == "requestable")
    in_progress_count = sum(
        1 for r in rows if r.get("status") in subtitles.ACTIVE_REQUEST_STATUSES
    )
    unavailable_count = sum(1 for r in rows if r.get("status") == "unavailable")
    can_redo_count = sum(1 for r in rows if r.get("can_redo"))
    distinct_reasons = list(
        dict.fromkeys(str(r["why"]) for r in rows if r.get("why"))
    )

    status_counts = {
        k: v
        for k, v in (
            ("available", available_count),
            ("requestable", requestable_count),
            ("in_progress", in_progress_count),
            ("unavailable", unavailable_count),
        )
        if v > 0
    }

    summary: dict[str, Any] = {
        "total_episodes": len(rows),
        "status_counts": status_counts,
        "can_redo": can_redo_count > 0,
    }
    if can_redo_count > 0:
        summary["can_redo_count"] = can_redo_count
    if distinct_reasons:
        summary["reasons"] = distinct_reasons

    if len(rows) <= max_sample:
        summary["episodes"] = rows
    else:
        def _ep_priority(r: dict[str, Any]) -> int:
            st = r.get("status")
            if st in subtitles.ACTIVE_REQUEST_STATUSES:
                return 0
            if st == "unavailable":
                return 1
            if st == "requestable":
                return 2
            if st == "available" and r.get("can_redo"):
                return 3
            return 4

        summary["episodes"] = sorted(rows, key=_ep_priority)[:max_sample]
        summary["episodes_truncated"] = True

    return summary


def _subtitle_rows(result: dict) -> list[dict]:
    rows = []
    for entry in result.get("episodes") or []:
        state = entry.get("state")
        row: dict[str, Any] = {"status": state}
        if label := subtitles.episode_label(entry):
            row["episode"] = label
        if why := subtitles.reason(state, entry.get("source"), entry.get("detail"), entry.get("origin")):
            row["why"] = why
        if state == "in_progress" and entry.get("detail"):
            row["stage"] = entry["detail"]  # queued / extracting / translating / paused
        if state == "available":
            if entry.get("origin"):
                row["origin"] = entry["origin"]  # omnisub / other / embedded
            row["can_redo"] = subtitles.retranslatable(entry)
        if entry.get("queue_position"):
            row["place_in_line"] = entry["queue_position"]
        rows.append(row)
    return rows


def _my_recent_requests_with_note_code(
    ctx: ToolContext, item: dict
) -> tuple[list[dict], tuple[str, dict[str, Any]] | None]:
    """The caller's own requests for this title, newest first — 'are mine ready?'."""
    ext_id = item.get("tmdb_id") if item.get("media_type") == "movie" else item.get("tvdb_id")
    if not ext_id:
        return [], None
    id_clause = (
        SubtitleRequest.tmdb_id == ext_id
        if item.get("media_type") == "movie"
        else SubtitleRequest.tvdb_id == ext_id
    )
    with ctx.db_session() as s:
        rows = s.exec(
            select(SubtitleRequest)
            .where(SubtitleRequest.user_id == ctx.user.id, id_clause)
            .order_by(col(SubtitleRequest.created_at).desc())
            .limit(12)
        ).all()
    out = []
    first_note_code: tuple[str, dict[str, Any]] | None = None
    for group in subtitles.group_rows(list(rows))[:2]:
        view = subtitles.public_group(group)
        entry: dict[str, Any] = {
            "request_id": view["id"],
            "scope": "whole show" if view["whole_show"] else (
                f"season {view['season']}" if view["season"] is not None else "movie"),
            "status": view["status"],
            "ready": f"{view['done']} of {view['total']}",
            "retranslation": view["retranslate"],
        }
        waiting = [e for e in view["episodes"] if e["state"] in subtitles.ACTIVE_STATES]
        if waiting:
            entry["still_working"] = [
                {"episode": subtitles.episode_label(e), "stage": e["state"],
                 **({"place_in_line": e["queue_position"]} if e.get("queue_position") else {})}
                for e in waiting[:5]
            ]
        failed = [e for e in view["episodes"] if e["state"] in (*subtitles.ERROR_STATES, "unavailable")]
        if failed:
            entry["failed_episodes"] = [
                {"episode": subtitles.episode_label(e), "state": e["state"],
                 **({"error": e["error"]} if e.get("error") else {})}
                for e in failed[:5]
            ]
        if view.get("error"):
            entry["error"] = view["error"]
        if note := subtitles.throughput_note(view["throughput"]):
            entry["why_waiting"] = note
            if first_note_code is None:
                first_note_code = subtitles.throughput_note_code(view["throughput"])
        out.append(entry)
    return out, first_note_code


def _subtitle_service_label(service: str, locale: str) -> str:
    en_label, el_label, _ = _MAINTENANCE_SERVICE_LABELS.get(
        service,
        ("This service", "Αυτή η υπηρεσία", False),
    )
    return el_label if locale == "el" else en_label


def _subtitle_outage_service_key(services: list[str]) -> str:
    unique = list(dict.fromkeys(s for s in services if s))
    if len(unique) == 1 and unique[0] in ("radarr", "sonarr"):
        return unique[0]
    return "media"


def _build_subtitle_library_unavailable_result(
    service: str,
    title: str,
    locale: str = "en",
) -> dict[str, Any]:
    en_label, el_label, is_plural = _MAINTENANCE_SERVICE_LABELS.get(
        service,
        ("This service", "Αυτή η υπηρεσία", False),
    )
    if locale == "el":
        adj = "διαθέσιμες" if is_plural else "διαθέσιμη"
        error = (
            f"{el_label} δεν είναι προσωρινά {adj}, οπότε δεν ήταν δυνατό να ελεγχθεί "
            f"η βιβλιοθήκη για «{title}». Δοκίμασε ξανά σε λίγο."
        )
    else:
        verb = "are" if is_plural else "is"
        error = (
            f"{en_label} {verb} temporarily unavailable, so the library could not be checked "
            f"for '{title}'. Please try again shortly."
        )
    return {
        "retryable": True,
        "error": error,
        "note": (
            "The library could not be checked right now because a media service is unavailable. "
            "Explain this plainly in the user's language and ask them to try again shortly. "
            "Do NOT say the title is missing from the server, do NOT offer to request the title, "
            "and do NOT call check_subtitles or request_subtitles again in this turn."
        ),
    }


async def _resolve_subtitle_library_titles(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
) -> tuple[list[dict], dict[str, Any] | None, Callable[[dict[str, Any]], dict[str, Any]]]:
    """Resolve subtitle library candidates while classifying full and partial Arr outages."""
    if subtitles.find_library_titles is not subtitles._default_find_library_titles:
        patched_items = await subtitles._call_patched_find_library_titles(
            title, media_type, year=year
        )
        result = subtitles.LibraryTitleSearchResult(
            items=patched_items, degraded={}, maintenance=[]
        )
    else:
        result = await subtitles.find_library_titles_with_status(title, media_type, year=year)
    items = result.items
    maintenance_services = list(
        dict.fromkeys(s.strip().lower() for s in result.maintenance if s and s.strip())
    )
    breaker_map = {
        s.strip().lower(): max(0, int(retry_after))
        for s, retry_after in result.circuit_breaker.items()
        if s and s.strip()
    }
    generic_degraded_services = list(
        dict.fromkeys(
            s.strip().lower()
            for s in result.degraded
            if s and s.strip() and s.strip().lower() not in breaker_map
        )
    )

    def _noop(payload: dict[str, Any]) -> dict[str, Any]:
        return payload

    if not items:
        if maintenance_services and not breaker_map and not generic_degraded_services:
            service_key = _subtitle_outage_service_key(maintenance_services)
            log.info(
                "Subtitle library lookup skipped for %r: %s in maintenance mode",
                title,
                ", ".join(maintenance_services),
            )
            return [], build_maintenance_tool_result(service_key, ctx.locale), _noop
        if breaker_map:
            failed_services = [
                *sorted(breaker_map),
                *maintenance_services,
                *generic_degraded_services,
            ]
            service_key = _subtitle_outage_service_key(failed_services)
            max_retry = max(breaker_map.values())
            log.info(
                "Subtitle library lookup skipped for %r: circuit breaker open (%s, retry in %ds)",
                title,
                ", ".join(sorted(breaker_map)),
                max_retry,
            )
            return [], build_circuit_breaker_tool_result(service_key, max_retry, ctx.locale), _noop
        if generic_degraded_services:
            failed_services = [*generic_degraded_services, *maintenance_services]
            service_key = _subtitle_outage_service_key(failed_services)
            unavail = _build_subtitle_library_unavailable_result(service_key, title, ctx.locale)
            if maintenance_services:
                maint_labels = [
                    _subtitle_service_label(svc, ctx.locale) for svc in maintenance_services
                ]
                unavail["maintenance"] = True
                unavail["maintenance_note"] = _partial_maintenance_note(maint_labels, ctx.locale)
            return [], unavail, _noop
        return [], None, _noop

    if maintenance_services:
        log.info(
            "Subtitle library lookup partial maintenance for %r: %s",
            title,
            ", ".join(maintenance_services),
        )
    if breaker_map:
        max_retry = max(breaker_map.values())
        log.info(
            "Subtitle library lookup partial circuit breaker for %r: %s (retry in %ds)",
            title,
            ", ".join(sorted(breaker_map)),
            max_retry,
        )

    def _attach_partial(payload: dict[str, Any]) -> dict[str, Any]:
        if maintenance_services:
            maint_labels = [
                _subtitle_service_label(svc, ctx.locale) for svc in maintenance_services
            ]
            payload["maintenance"] = True
            payload["maintenance_note"] = _partial_maintenance_note(maint_labels, ctx.locale)
        if breaker_map:
            breaker_labels = [
                _subtitle_service_label(svc, ctx.locale) for svc in sorted(breaker_map)
            ]
            max_retry = max(breaker_map.values())
            payload["circuit_breaker_open"] = True
            payload["retry_after"] = max_retry
            payload["circuit_breaker_note"] = _partial_circuit_breaker_note(
                breaker_labels, max_retry, ctx.locale
            )
        if generic_degraded_services:
            degraded_labels = [
                _subtitle_service_label(svc, ctx.locale) for svc in generic_degraded_services
            ]
            joined = ", ".join(degraded_labels)
            payload["partial"] = (
                f"Δεν ήταν δυνατός ο έλεγχος: {joined}."
                if ctx.locale == "el"
                else f"Could not check {joined}."
            )
        return payload

    return items, None, _attach_partial


async def check_subtitles(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
    season: int | None = None,
    episode: int | None = None,
) -> dict:
    """Which Greek subtitles exist for a library title, and which can be made."""
    if not omnisub.configured:
        return _SUBTITLES_OFF
    if not title or not title.strip():
        return {"error": "No title was provided."}

    items, lookup_error, attach_partial = await _resolve_subtitle_library_titles(
        ctx, title, media_type, year
    )
    if lookup_error is not None:
        return lookup_error
    if not items:
        el = ctx.locale == "el"
        return {
            "found": False,
            "title": title,
            "note": (
                "Not on the server with a downloaded file yet. Subtitles can only be "
                "made for titles the server has — check_media can tell them whether it is "
                "downloading or needs to be requested. Do NOT call check_subtitles or "
                "request_subtitles again for this title in this turn."
            ),
            "_options": [
                _opt(
                    "Έλεγξε τη διαθεσιμότητα" if el else "Check availability",
                    prompt=(
                        f"Έλεγξε τη διαθεσιμότητα για «{title}»."
                        if el
                        else f"Check availability for {title}."
                    ),
                ),
                _escalate_option(
                    ctx.locale,
                    prompt=(
                        f"Ειδοποίησε τον {settings.owner_display_name} για τους υπότιτλους του «{title}»."
                        if el
                        else f"Notify {settings.owner_display_name} about subtitles for {title}."
                    ),
                ),
            ],
        }
    item = items[0]
    if item["media_type"] == "movie":
        season = None
        episode = None
    try:
        result = await subtitles.lookup(
            item,
            season,
            [episode] if episode is not None and season is not None else None,
        )
    except OmnisubError as exc:
        return _subtitle_error(exc, ctx.locale)

    payload: dict[str, Any] = {
        "found": True,
        "title": item["title"],
        "year": item["year"],
        "media_type": item["media_type"],
        "language": subtitles.language_name(result.get("language") or omnisub.language, "en"),
    }
    widget_seasons: list[dict[str, Any]] | None = None
    requestable_count = 0
    available_count = 0
    in_progress_count = 0
    unavailable_count = 0
    summary_note: str | None = None
    summary_note_code: str | None = None
    summary_note_params: dict[str, Any] | None = None

    if result.get("seasons"):
        payload["seasons"] = [
            {
                "season": s["season"],
                "downloaded_episodes": s.get("downloaded"),
                "with_greek_subtitles": s.get("with_subtitle"),
            }
            for s in result["seasons"]
        ]
        widget_seasons = [
            {
                "season": s["season"],
                "downloaded": int(s.get("downloaded") or 0),
                "with_greek": int(s.get("with_subtitle") or 0),
            }
            for s in result["seasons"]
        ]
        available_count = sum(s["with_greek"] for s in widget_seasons)
        requestable_count = sum(
            max(0, s["downloaded"] - s["with_greek"]) for s in widget_seasons
        )
        unavailable_count = int((result.get("summary") or {}).get("unavailable") or 0)
        payload["note"] = "Per-season overview returned (no season specified)."
    else:
        rows = _subtitle_rows(result)
        ep_summary = _summarize_subtitle_rows(rows)
        status_counts = ep_summary["status_counts"]
        available_count = status_counts.get("available", 0)
        requestable_count = status_counts.get("requestable", 0)
        in_progress_count = status_counts.get("in_progress", 0)
        unavailable_count = status_counts.get("unavailable", 0)
        payload.update(ep_summary)

        if unavailable_count > 0:
            first_why = next((r.get("why") for r in rows if r.get("status") == "unavailable" and r.get("why")), None)
            if first_why:
                summary_note = str(first_why)
            first_unavail_ep = next(
                (ep for ep in (result.get("episodes") or []) if ep.get("state") == "unavailable"),
                None,
            )
            if first_unavail_ep is not None:
                summary_note_code = subtitles.reason_code(
                    first_unavail_ep.get("state"),
                    first_unavail_ep.get("source"),
                    first_unavail_ep.get("detail"),
                    first_unavail_ep.get("origin"),
                )
        states = {r.get("status") for r in rows}
        state_cues: list[str] = []
        if "requestable" in states:
            state_cues.append("requestable")
        if "available" in states:
            state_cues.append("available")
        if "unavailable" in states:
            state_cues.append("unavailable (see why)")
        if states & subtitles.ACTIVE_REQUEST_STATUSES:
            state_cues.append("in_progress (see status/queue/why_waiting)")
        payload["note"] = (
            f"States present: {', '.join(state_cues)}."
            if state_cues
            else "No actionable episodes returned."
        )
    mine, throughput_code_info = _my_recent_requests_with_note_code(ctx, item)
    if mine:
        payload["my_requests"] = mine
        if not summary_note:
            summary_note = next((m.get("why_waiting") for m in mine if m.get("why_waiting")), None)
            if throughput_code_info is not None:
                summary_note_code, params = throughput_code_info
                if params:
                    summary_note_params = params
    if len(items) > 1:
        payload["alternatives"] = [
            {"title": i["title"], "year": i["year"], "media_type": i["media_type"]}
            for i in items[1:4]
        ]

    sub_widget: dict[str, Any] = {
        "kind": "subtitles_status",
        "title": item["title"],
        "year": item["year"],
        "media_type": item["media_type"],
        "poster": item.get("poster"),
        "requestable_count": requestable_count,
        "available_count": available_count,
        "in_progress_count": in_progress_count,
        "unavailable_count": unavailable_count,
        "summary_note": summary_note,
    }
    if summary_note_code:
        sub_widget["summary_note_code"] = summary_note_code
    if summary_note_params:
        sub_widget["summary_note_params"] = summary_note_params
    if widget_seasons is not None:
        sub_widget["seasons"] = widget_seasons
    payload["_widgets"] = [sub_widget]
    if unavailable_count > 0 and requestable_count == 0 and available_count == 0 and in_progress_count == 0:
        owner = settings.owner_display_name
        payload["_options"] = [
            _escalate_option(
                ctx.locale,
                prompt=(
                    f"Ειδοποίησε τον {owner} ότι οι υπότιτλοι για «{item['title']}» δεν είναι διαθέσιμοι."
                    if ctx.locale == "el"
                    else f"Notify {owner} that subtitles for {item['title']} are unavailable."
                ),
            )
        ]
    return attach_partial(payload)


def _download_service_labels(service: str) -> tuple[str, str, str, str, str]:
    """Return plain-language viewer labels for download messages.

    Returns ``(en_title, en_lower, el_title, el_lower, el_locative)`` derived from
    ``_MAINTENANCE_SERVICE_LABELS`` so internal service names never leak into
    viewer-facing confirmation receipts.
    """
    en_label, el_label, _ = _MAINTENANCE_SERVICE_LABELS.get(
        (service or "").strip().lower(),
        ("This service", "Αυτή η υπηρεσία", False),
    )
    en_lower = en_label[0].lower() + en_label[1:] if en_label else "this service"
    el_lower = el_label[0].lower() + el_label[1:] if el_label else "αυτή η υπηρεσία"
    if el_label.startswith("Η "):
        el_locative = f"στη {el_label[2:]}"
    else:
        el_locative = "σε αυτή την υπηρεσία"
    return en_label, en_lower, el_label, el_lower, el_locative


def _format_download_message(
    *,
    el: bool,
    is_ok: bool,
    resolved_type: str,
    title: str,
    season: int | None,
    episode: int | None,
    res: dict[str, Any],
) -> str:
    if is_ok:
        if resolved_type == "show" and season is not None and episode is not None:
            base_msg = (
                f"Ξεκίνησε νέα αναζήτηση για το «{title}» (S{season:02d}E{episode:02d})."
                if el
                else f"Started a new search for {title} (S{season:02d}E{episode:02d})."
            )
        elif resolved_type == "show" and season is not None:
            base_msg = (
                f"Ξεκίνησε νέα αναζήτηση για το «{title}» (σεζόν {season})."
                if el
                else f"Started a new search for {title} (season {season})."
            )
        else:
            base_msg = (
                f"Ξεκίνησε νέα αναζήτηση για το «{title}»."
                if el
                else f"Started a new search for {title}."
            )
        warning_code = res.get("warning_code")
        warning = res.get("warning")
        if warning_code == "monitored_state_update_failed":
            localized_warning = (
                "Δεν ήταν δυνατή η ενημέρωση της κατάστασης παρακολούθησης."
                if el
                else "Could not update the monitored state."
            )
            return (
                f"{base_msg} Προειδοποίηση: {localized_warning}"
                if el
                else f"{base_msg} Warning: {localized_warning}"
            )
        if warning or warning_code:
            localized_warning = (
                "Ορισμένες ρυθμίσεις δεν μπόρεσαν να ενημερωθούν αυτόματα."
                if el
                else "Some library settings could not be updated automatically."
            )
            return (
                f"{base_msg} Προειδοποίηση: {localized_warning}"
                if el
                else f"{base_msg} Warning: {localized_warning}"
            )
        return base_msg
    if res.get("not_in_library"):
        return (
            f"Το «{title}» δεν υπάρχει ακόμα στη βιβλιοθήκη του server — "
            "τα νέα αιτήματα γίνονται μόνο μέσω της Plex Watchlist σου."
            if el
            else f"{title} is not in the server library yet — new requests must go through your Plex Watchlist."
        )
    if el:
        return (
            f"Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «{title}». "
            "Δοκίμασε ξανά σε λίγο."
        )
    err = res.get("error") or res.get("message") or "Search failed."
    return f"Could not start a search for {title}: {err}"


async def execute_download_media(ctx: ToolContext, payload: dict) -> dict:
    """Re-search on Radarr or Sonarr, for an exact library item the user confirmed.

    `payload` is the confirmation prepared by `prepare_download_media`: it
    carries the resolved TMDB or TVDB id, so the click acts on the title shown
    on the card and not on whatever a fresh search would return.
    """
    el = ctx.locale == "el"
    resolved_type = payload["media_type"]
    title = payload["title"]
    year = payload.get("year")
    season = payload.get("season")
    episode = payload.get("episode")
    service = "radarr" if resolved_type == "movie" else "sonarr"

    try:
        outcome = await dispatch_arr_auto_search(
            ctx.user,
            ctx.session,
            title=title,
            resolved_type=resolved_type,
            year=year,
            tmdb_id=payload.get("tmdb_id"),
            tvdb_id=payload.get("tvdb_id"),
            season=season,
            episode=episode,
            search_now=True,
            admin_bypasses_can_request=True,
            enforce_ownership=False,
            sync_watchlist=False,
            short_circuit_not_in_library=False,
            audit_backend=service,
            record_error_audit=False,
            use_is_complete_for_shows=True,
            include_empty_show_detail_fields=True,
            clear_caches=True,
            catch_commit_errors=False,
        )

        blocked = outcome.get("blocked_reason")
        if blocked == "requests_disabled":
            return confirm_permanent_error(
                f"Τα αιτήματα είναι απενεργοποιημένα για τον λογαριασμό σου. Μίλα με τον {settings.owner_display_name}."
                if el
                else f"Media requests are disabled on your account. Contact {settings.owner_display_name}."
            )
        if blocked == "not_configured":
            service_label = service.title()
            en_title, _, el_title, _, _ = _download_service_labels(service)
            return _download_failure(
                service,
                title,
                f"{service_label} is not configured on this server.",
                message=(
                    f"{el_title} δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
                    if el
                    else f"{en_title} is not configured on this server."
                ),
                retryable=False,
            )

        res = outcome["res"]
        is_ok = outcome["is_ok"]
        has_file = outcome["has_file"]
        is_complete = bool(outcome.get("is_complete", has_file))
        monitored_val = bool(res["monitored"]) if "monitored" in res else bool(is_ok)
        already_existed = outcome["already_existed"]
        search_fired = bool(res.get("search_initiated", True)) and is_ok
        resolved_title = outcome["resolved_title"]
        cmd_name = outcome["command_name"]
        err_diag = (
            None
            if is_ok
            else (res.get("error") or res.get("message") or f"{service.title()} search failed.")
        )
        localized_msg = _format_download_message(
            el=el,
            is_ok=is_ok,
            resolved_type=resolved_type,
            title=resolved_title,
            season=season,
            episode=episode,
            res=res,
        )

        out: dict[str, Any] = {
            "ok": is_ok,
            "service": service,
            "action": res.get("action"),
            "already_existed": already_existed,
            "title": resolved_title,
            "year": res.get("year"),
            "has_file": has_file,
            "is_complete": is_complete,
            "search_initiated": search_fired,
            "not_in_library": bool(res.get("not_in_library")),
            "message": localized_msg,
            # Canonical F6 diagnostic fields:
            "created_new": not already_existed if is_ok else False,
            "already_present": already_existed,
            "search_fired": search_fired,
            "command_name": cmd_name if is_ok else None,
            "monitored": monitored_val,
            "error_diagnosis": err_diag,
        }
        if not is_ok:
            out["retryable"] = not bool(res.get("not_in_library"))
        if res.get("warning"):
            out["warning"] = res["warning"]
        if res.get("warning_code"):
            out["warning_code"] = res["warning_code"]
        if res.get("diagnostic"):
            out["diagnostic"] = res["diagnostic"]
        if resolved_type != "movie":
            out["season"] = season
            out["episode"] = episode
        return out

    except ServiceMaintenanceError:
        raise
    except CircuitBreakerOpenError as exc:
        log.info(
            "download_media deferred for %s: %s circuit breaker open (retry in %ds)",
            title,
            exc.service,
            exc.retry_after,
        )
        breaker = build_integration_exec_error(exc, ctx.locale)
        assert breaker is not None
        msg = breaker["message"]
        return {
            **_download_failure(service, title, msg),
            "media_type": resolved_type,
            **breaker,
        }
    except IntegrationError as exc:
        log.warning("download_media failed for %s: %s", title, sanitize_error_message(exc))
        err_msg = exc.public_message
        service_label = service.title()
        _, en_lower, _, el_lower, _ = _download_service_labels(service)
        return confirm_retryable_error(
            f"Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «{title}» γιατί {el_lower} επέστρεψε σφάλμα. Δοκίμασε ξανά σε λίγο."
            if el
            else f"Could not start a search for {title} because {en_lower} returned an error. Please try again shortly.",
            title=title,
            media_type=resolved_type,
            service=service,
            error=err_msg,
            error_diagnosis=f"Service error ({service_label}): {err_msg}",
            created_new=False,
            already_present=False,
            search_fired=False,
            command_name=None,
            monitored=False,
        )
    except Exception as exc:
        log.warning("download_media failed for %s: %s", title, sanitize_error_message(exc))
        service_label = service.title()
        _, en_lower, _, el_lower, el_locative = _download_service_labels(service)
        if isinstance(exc, httpx.TimeoutException):
            err_msg = f"[{service}] timed out"
            user_msg = (
                f"Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «{title}» γιατί {el_lower} δεν απάντησε εγκαίρως. Δοκίμασε ξανά σε λίγο."
                if el
                else f"Could not start a search for {title} because {en_lower} timed out. Please try again shortly."
            )
        elif isinstance(exc, httpx.TransportError):
            err_msg = f"[{service}] unreachable"
            user_msg = (
                f"Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «{title}» γιατί {el_lower} δεν είναι προσβάσιμη αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο."
                if el
                else f"Could not start a search for {title} because {en_lower} is currently unreachable. Please try again shortly."
            )
        else:
            err_msg = f"[{service}] request failed"
            user_msg = (
                f"Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «{title}» λόγω απρόσμενου σφάλματος {el_locative}. Δοκίμασε ξανά σε λίγο."
                if el
                else f"Could not start a search for {title} due to an unexpected error with {en_lower}. Please try again shortly."
            )
        return confirm_retryable_error(
            user_msg,
            title=title,
            media_type=resolved_type,
            service=service,
            error=err_msg,
            error_diagnosis=f"Service error ({service_label}): {err_msg}",
            created_new=False,
            already_present=False,
            search_fired=False,
            command_name=None,
            monitored=False,
        )


# --------------------------------------------------------------------------
# Write tools — phase 1: prepare a confirmation card (no side effects)
# --------------------------------------------------------------------------

def _download_failure(
    service: str,
    title: str,
    error: str,
    *,
    message: str | None = None,
    retryable: bool | None = None,
) -> dict:
    """The structured failure shape the chat and the UI both read."""
    out: dict[str, Any] = {
        "ok": False,
        "service": service,
        "title": title,
        "error": error,
        "error_diagnosis": error,
        "created_new": False,
        "already_present": False,
        "search_fired": False,
        "command_name": None,
        "monitored": False,
    }
    if message is not None:
        out["message"] = message
    if retryable is not None:
        if not isinstance(retryable, bool):
            raise TypeError(
                f"_download_failure requires bool retryable, got {type(retryable).__name__}"
            )
        out["retryable"] = retryable
    return out


def _download_breaker_failure(
    service: str,
    title: str,
    exc: CircuitBreakerOpenError,
    locale: str,
) -> dict[str, Any]:
    """Structured retryable failure shape when Radarr/Sonarr circuit breaker is open."""
    breaker = build_circuit_breaker_tool_result(exc.service, exc.retry_after, locale)
    return {
        **_download_failure(service, title, breaker["error"]),
        **breaker,
    }


async def prepare_download_media(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
    season: int | None = None,
    episode: int | None = None,
) -> dict:
    """Resolve the exact Radarr or Sonarr library item a re-search would touch.

    Read-only. Refuses titles that are not yet in the server library (those
    must go through the user's Plex Watchlist via `request_media`), and for
    non-admin callers verifies item ownership or missing-and-monitored state.
    """
    el = ctx.locale == "el"
    owner = settings.owner_display_name
    if ctx.user.role != Role.ADMIN and not getattr(ctx.user, "can_request", True):
        return {
            "ok": False,
            "error": (
                f"Τα αιτήματα είναι απενεργοποιημένα για τον λογαριασμό σου. Μίλα με τον {owner}."
                if el
                else f"Media requests are disabled on your account. Contact {owner}."
            ),
            "_options": [
                _escalate_option(
                    ctx.locale,
                    prompt=(
                        f"Ζήτησε από τον {owner} να ενεργοποιήσει τα αιτήματα για τον λογαριασμό μου."
                        if el
                        else f"Ask {owner} to enable media requests on my account."
                    ),
                )
            ],
        }
    inferred_candidates: dict[str, list[dict[str, Any]] | IntegrationError] = {}
    resolved_type = media_type
    if not resolved_type:
        if season is not None or episode is not None:
            resolved_type = "show"
        else:
            lookup_tasks: list[tuple[str, Any]] = []
            if radarr.configured:
                lookup_tasks.append(("radarr", radarr.lookup(title)))
            if sonarr.configured:
                lookup_tasks.append(("sonarr", sonarr.lookup(title)))

            raw_lookups = (
                await asyncio.gather(*(coro for _, coro in lookup_tasks), return_exceptions=True)
                if lookup_tasks
                else []
            )
            lookup_outcomes = dict(zip((name for name, _ in lookup_tasks), raw_lookups))

            rad_res = lookup_outcomes.get("radarr", [])
            son_res = lookup_outcomes.get("sonarr", [])
            maint_lookups: list[ServiceMaintenanceError] = []
            for svc_name, res in (("radarr", rad_res), ("sonarr", son_res)):
                if isinstance(res, ServiceMaintenanceError):
                    log.info("prepare_download_media %s lookup skipped: service in maintenance mode", svc_name)
                    maint_lookups.append(res)
                elif isinstance(res, BaseException) and not isinstance(res, IntegrationError):
                    raise res
                if svc_name in lookup_outcomes:
                    inferred_candidates[svc_name] = res

            if lookup_tasks and len(maint_lookups) == len(lookup_tasks):
                raise maint_lookups[0]

            rad_cand = [] if isinstance(rad_res, IntegrationError) else rad_res
            son_cand = [] if isinstance(son_res, IntegrationError) else son_res
            if son_cand and not rad_cand:
                resolved_type = "show"
            elif rad_cand:
                resolved_type = "movie"
            else:
                # Neither lookup returned matches. If one of the services failed
                # (outage, circuit breaker, or maintenance), propagate that failure
                # instead of hiding a Sonarr/Radarr outage as "Not found".
                for svc_name, res in (("sonarr", son_res), ("radarr", rad_res)):
                    if isinstance(res, ServiceMaintenanceError):
                        raise res
                    if isinstance(res, CircuitBreakerOpenError):
                        return _download_breaker_failure(svc_name, title, res, ctx.locale)
                    if isinstance(res, IntegrationError):
                        _, en_lower, _, el_lower, _ = _download_service_labels(svc_name)
                        return _download_failure(
                            svc_name,
                            title,
                            res.public_message,
                            message=(
                                f"Δεν ήταν δυνατή η αναζήτηση για το «{title}» γιατί {el_lower} δεν ανταποκρίνεται αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο."
                                if el
                                else f"Could not look up {title} because {en_lower} is currently unavailable. Please try again shortly."
                            ),
                            retryable=True,
                        )
                resolved_type = "movie"

    if resolved_type == "movie":
        service, client = "radarr", radarr
    else:
        service, client = "sonarr", sonarr

    if not client.configured:
        en_title, _, el_title, _, _ = _download_service_labels(service)
        return _download_failure(
            service,
            title,
            f"{service.title()} is not configured on this server.",
            message=(
                f"{el_title} δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
                if el
                else f"{en_title} is not configured on this server."
            ),
            retryable=False,
        )

    if service in inferred_candidates:
        cached_lookup = inferred_candidates[service]
        if isinstance(cached_lookup, ServiceMaintenanceError):
            raise cached_lookup
        if isinstance(cached_lookup, CircuitBreakerOpenError):
            return _download_breaker_failure(service, title, cached_lookup, ctx.locale)
        if isinstance(cached_lookup, IntegrationError):
            _, en_lower, _, el_lower, _ = _download_service_labels(service)
            return _download_failure(
                service,
                title,
                cached_lookup.public_message,
                message=(
                    f"Δεν ήταν δυνατή η αναζήτηση για το «{title}» γιατί {el_lower} δεν ανταποκρίνεται αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο."
                    if el
                    else f"Could not look up {title} because {en_lower} is currently unavailable. Please try again shortly."
                ),
                retryable=True,
            )
        candidates = cached_lookup
    else:
        try:
            candidates = await client.lookup(title)
        except ServiceMaintenanceError:
            raise
        except CircuitBreakerOpenError as exc:
            return _download_breaker_failure(service, title, exc, ctx.locale)
        except IntegrationError as exc:
            _, en_lower, _, el_lower, _ = _download_service_labels(service)
            return _download_failure(
                service,
                title,
                exc.public_message,
                message=(
                    f"Δεν ήταν δυνατή η αναζήτηση για το «{title}» γιατί {el_lower} δεν ανταποκρίνεται αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο."
                    if el
                    else f"Could not look up {title} because {en_lower} is currently unavailable. Please try again shortly."
                ),
                retryable=True,
            )

    if year:
        exact = [c for c in candidates if c.get("year") == year]
        if exact:
            candidates = exact
    if not candidates:
        return _download_failure(
            service,
            title,
            f"Not found on {service.title()} lookup for {title}.",
            message=f"Δεν βρέθηκε το «{title}»." if el else f"Could not find '{title}'.",
            retryable=False,
        )

    best = candidates[0]
    resolved_title = best.get("title") or title
    if resolved_type == "movie":
        ext_key = "tmdb_id"
        ext_id = best.get("tmdbId")
    else:
        ext_key = "tvdb_id"
        ext_id = best.get("tvdbId")

    library = None
    if ext_id:
        try:
            library = await client.get_by_external_id(ext_id)
        except ServiceMaintenanceError:
            raise
        except CircuitBreakerOpenError as exc:
            return _download_breaker_failure(service, resolved_title, exc, ctx.locale)
        except IntegrationError as exc:
            return _download_failure(service, resolved_title, exc.public_message)

    if library is None:
        limit_summary = await _fetch_limit_summary(ctx)
        if is_limited_for(limit_summary, resolved_type):
            _, widget = await _resolve_quota_watchlist(
                ctx,
                limit_summary,
                focus_media_type=resolved_type,
            )
            return {
                "ok": False,
                "blocked_by_limit": True,
                "service": service,
                "title": resolved_title,
                "quota": _compact_quota(limit_summary),
                "_widgets": [widget],
                "error_diagnosis": (
                    "Έχεις φτάσει το όριο αιτημάτων σου."
                    if el
                    else "You have reached your current request limit."
                ),
                "note": (
                    "User hit their Pulsarr limit. Do NOT force download. Tell them "
                    "to watch or remove items from their watchlist using the card below."
                ),
                "_options": [
                    _opt(
                        "Δες τα αιτήματά μου" if el else "View my requests",
                        prompt=(
                            "Δείξε μου τα αιτήματα και τη Watchlist μου."
                            if el
                            else "Show my requests and Watchlist."
                        ),
                    ),
                    _escalate_option(
                        ctx.locale,
                        prompt=(
                            f"Ειδοποίησε τον {owner} για το όριο αιτημάτων μου ({resolved_title})."
                            if el
                            else f"Notify {owner} about my request limit for {resolved_title}."
                        ),
                    ),
                ],
            }
        return {
            "ok": False,
            "not_in_library": True,
            "service": service,
            "title": resolved_title,
            "error_diagnosis": "Not in library yet — must be requested via Plex Watchlist.",
            "created_new": False,
            "already_present": False,
            "search_fired": False,
            "command_name": None,
            "monitored": False,
            "note": (
                "Title is not in the server library yet. Requests must go through "
                "Plex Watchlist — call request_media instead if the user wants to request it."
            ),
            "_options": [
                _opt(
                    "Ζήτησέ το μέσω Watchlist" if el else "Request via Watchlist",
                    prompt=(
                        f"Ζήτησε το «{resolved_title}»."
                        if el
                        else f"Request {resolved_title}."
                    ),
                ),
                _escalate_option(ctx.locale),
            ],
        }

    research_kwargs: dict[str, Any] = {}
    if ctx.session is None and ctx.session_factory is not None:
        research_kwargs["session_factory"] = ctx.db_session
    if ctx.user.role != Role.ADMIN and not await is_library_item_research_allowed(
        ctx.user,
        ctx.session,
        client=client,
        resolved_type=resolved_type,
        library_item=library,
        item_title=resolved_title,
        season=season,
        plex_token=ctx.plex_token(),
        **research_kwargs,
    ):
        return {
            "ok": False,
            "not_allowed": True,
            "service": service,
            "title": resolved_title,
            "error_diagnosis": (
                "Αυτός ο τίτλος δεν ανήκει στα αιτήματά σου και δεν λείπει/παρακολουθείται."
                if el
                else "This title is not one of your requests and is not a missing monitored item."
            ),
            "created_new": False,
            "already_present": True,
            "search_fired": False,
            "command_name": None,
            "monitored": bool(library.get("monitored")),
            "note": (
                "Refused by policy: non-admin users can only re-search titles they own "
                "(Plex Watchlist, Arr user tag, or RequestAudit) or items already missing "
                "and monitored in Radarr/Sonarr. Suggest using `request_media` (Plex "
                "Watchlist) or contacting the server owner."
            ),
            "_options": [
                _opt(
                    "Αίτημα μέσω Watchlist" if el else "Request via Watchlist",
                    prompt=(
                        f"Ζήτησε το «{resolved_title}» μέσω Plex Watchlist."
                        if el
                        else f"Please request {resolved_title} via Plex Watchlist."
                    ),
                ),
                _escalate_option(
                    ctx.locale,
                    prompt=(
                        f"Ειδοποίησε τον {owner} να ελέγξει/ψάξει ξανά το «{resolved_title}»."
                        if el
                        else f"Ask {owner} to check/re-search {resolved_title}."
                    ),
                ),
            ],
        }

    confirm_label = "Ψάξε ξανά" if el else "Search again"
    return {
        "confirmation": {
            "kind": "download_media",
            "media_type": resolved_type,
            "title": resolved_title,
            "year": best.get("year") or year,
            ext_key: ext_id,
            "season": season,
            "episode": episode,
            "in_library": True,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT say it has been added or searched yet.",
        ),
    }


async def prepare_request_media(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
) -> dict:
    """Resolve a title to concrete Plex Discover candidates.

    Read-only. Nothing reaches the watchlist until the user clicks confirm.
    """
    if ctx.user.role != Role.ADMIN and not getattr(ctx.user, "can_request", True):
        el = ctx.locale == "el"
        owner = settings.owner_display_name
        return {
            "error": (
                f"Τα αιτήματα είναι απενεργοποιημένα για τον λογαριασμό σου. Μίλα με τον {owner} αν χρειάζεσαι πρόσβαση."
                if el
                else f"Media requests are disabled on your account. Contact {owner} if you need access."
            ),
            "_options": [
                _escalate_option(
                    ctx.locale,
                    prompt=(
                        f"Ζήτησε από τον {owner} να ενεργοποιήσει τα αιτήματα για τον λογαριασμό μου."
                        if el
                        else f"Ask {owner} to enable media requests on my account."
                    ),
                )
            ],
        }

    token = ctx.plex_token()
    if not token:
        return {
            "error": (
                "This user's Plex account is no longer linked, so a request cannot "
                "be submitted for them. Ask them to sign out and sign in again."
            )
        }

    query = f"{title} {year}" if year else title
    search_res, limit_res = await asyncio.gather(
        plex_discover.search(query, token, media_type=media_type),
        _fetch_limit_summary(ctx),
        return_exceptions=True,
    )
    if isinstance(limit_res, BaseException):
        raise limit_res
    if isinstance(search_res, TRANSIENT_SERVICE_ERRORS):
        raise search_res
    if isinstance(search_res, IntegrationError):
        log.warning("Discover search failed for %r: %s", title, search_res)
        return {"error": "Plex search is not responding right now."}
    if isinstance(search_res, BaseException):
        raise search_res
    candidates = search_res
    limit_summary: dict[str, Any] | None = limit_res

    if not candidates:
        return {
            "error": (
                f"Nothing on Plex matches '{title}'. Ask the user to check the "
                "spelling or give the original title."
            )
        }

    if year:
        exact = [c for c in candidates if c.get("year") == year]
        if exact:
            candidates = exact

    cand_slice = candidates[:5]
    cand_media_type = media_type or (cand_slice[0].get("media_type") if cand_slice else None)
    confirm_label = "Προσθήκη στη Watchlist" if ctx.locale == "el" else "Add to Watchlist"

    confirmation: dict[str, Any] = {
        "kind": "request_media",
        "candidates": cand_slice,
    }
    compact_candidates = [
        _strip_none(
            {
                "title": c.get("title"),
                "year": c.get("year"),
                "media_type": c.get("media_type"),
            }
        )
        for c in cand_slice
    ]
    out: dict[str, Any] = {
        "confirmation": confirmation,
        "candidates": compact_candidates,
        "confirm_button_label": confirm_label,
    }

    if is_limited_for(limit_summary, cand_media_type):
        meter = _pick_exceeded_meter(limit_summary, cand_media_type)
        confirmation["quota_warning"] = {
            "exceeded": bool(meter.get("exceeded")),
            "used": int(meter.get("used") or 0),
            "limit": meter.get("limit"),
            "reset_date": meter.get("reset_date"),
            "watchlist_cap_exceeded": bool(meter.get("watchlist_cap_exceeded")),
        }
        _, widget = await _resolve_quota_watchlist(
            ctx,
            limit_summary,
            token=token,
            focus_media_type=cand_media_type,
        )
        out["_widgets"] = [widget]
        out["quota_warning"] = confirmation["quota_warning"]
        out["note"] = _confirm_note(
            confirm_label,
            "The user has hit their current request limit (check quota_warning for "
            "used/limit and reset_date). Tell them clearly they should watch their "
            "existing watchlisted items or remove items they no longer want using the "
            "watchlist card below — if they still add this one, it will wait on their "
            "watchlist until a slot frees up. Do NOT say the request has been sent.",
        )
    else:
        out["note"] = _confirm_note(
            confirm_label,
            "Do NOT say the request has been sent.",
        )

    return out


async def prepare_remove_from_watchlist(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
) -> dict:
    """Resolve an item on the caller's Plex watchlist for removal confirmation."""
    token = ctx.plex_token()
    if not token:
        return {
            "error": (
                "This user's Plex account is no longer linked, so their watchlist "
                "cannot be updated. Ask them to sign out and sign in again."
            )
        }

    try:
        watchlist = await plex_discover.get_watchlist(token)
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("Watchlist fetch failed for %s: %s", ctx.user.username, exc)
        return {"error": "Plex watchlist is not responding right now."}

    if not watchlist:
        return {"error": "Your Plex watchlist is currently empty."}

    norm_query = _normalize_title(title)
    scored: list[tuple[tuple[int, int, int], dict]] = []
    for item in watchlist:
        item_title = str(item.get("title") or "")
        if not item_title:
            continue
        norm_item = _normalize_title(item_title)
        exact = 1 if norm_item == norm_query else 0
        matched = exact or (1 if _matches_title(title, item_title) else 0)
        if not matched:
            continue
        type_ok = 1 if (not media_type or _type_matches(media_type, item.get("media_type"))) else 0
        year_ok = 1 if (year and item.get("year") and abs(int(item["year"]) - int(year)) <= 1) else 0
        scored.append(((exact, type_ok, year_ok), item))

    if not scored:
        return {
            "error": f"'{title}' was not found on your Plex watchlist.",
            "watchlist_titles": [str(w.get("title")) for w in watchlist[:10] if w.get("title")],
        }

    scored.sort(key=lambda pair: pair[0], reverse=True)
    best = scored[0][1]

    confirm_label = "Αφαίρεση από Watchlist" if ctx.locale == "el" else "Remove from Watchlist"
    return {
        "confirmation": {
            "kind": "remove_from_watchlist",
            "title": best.get("title") or title,
            "year": best.get("year"),
            "media_type": best.get("media_type") or media_type or "movie",
            "rating_key": str(best.get("rating_key") or ""),
            "thumb": best.get("thumb"),
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT say it has been removed yet.",
        ),
    }


async def prepare_rescue_leaving_soon(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
) -> dict:
    """Resolve an item in Maintainerr's Leaving Soon list for rescue confirmation."""
    if not maintainerr.configured:
        return {"error": "Automatic cleanup / Leaving Soon tracking is not configured on this server."}

    try:
        leaving = await maintainerr.get_leaving_soon()
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("Maintainerr leaving-soon fetch failed: %s", exc)
        return {"error": "Could not check the Leaving Soon list right now."}

    if not leaving:
        return {"error": "There are currently no movies or shows scheduled for deletion."}

    norm_query = _normalize_title(title)
    scored: list[tuple[tuple[int, int, int], dict]] = []
    for item in leaving:
        item_title = str(item.get("title") or "")
        norm_item = _normalize_title(item_title)
        if norm_item == norm_query:
            match_rank = 2
        elif _matches_title(title, item_title):
            match_rank = 1
        elif len(norm_query) >= 4 and norm_item.startswith(f"{norm_query} "):
            match_rank = 0
        else:
            continue
        type_ok = 1 if (not media_type or _type_matches(media_type, item.get("media_type"))) else 0
        days_prio = -int(item.get("days_left") or 999)
        scored.append(((match_rank, type_ok, days_prio), item))

    if not scored:
        return {
            "error": f"'{title}' is not currently scheduled for deletion.",
            "leaving_soon_titles": [str(it.get("title")) for it in leaving[:10] if it.get("title")],
        }

    scored.sort(key=lambda pair: pair[0], reverse=True)
    best = scored[0][1]

    confirm_label = "Ναι, σώσε το" if ctx.locale == "el" else "Save from deletion"
    return {
        "confirmation": {
            "kind": "rescue_leaving_soon",
            "title": best.get("title") or title,
            "year": best.get("year"),
            "media_type": best.get("media_type") or media_type or "movie",
            "days_left": best.get("days_left"),
            "poster": best.get("poster"),
            "media_server_id": str(best.get("media_server_id") or ""),
            "collection_id": int(best.get("collection_id") or 0),
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT say it has been saved or rescued yet.",
        ),
    }


async def prepare_contact_owner(ctx: ToolContext, summary: str) -> dict:
    """Assemble the escalation payload, including live diagnostics.

    Attaching the diagnosis here is what turns "plex is broken" into a report
    the owner can act on without a round of questions.
    """
    diagnostics: dict[str, Any] = {}

    if tautulli.configured and ctx.user.tautulli_user_id:
        if is_service_in_maintenance("tautulli"):
            log.debug("prepare_contact_owner skipped Tautulli diagnostics (maintenance mode)")
            diagnostics["sessions"] = []
            diagnostics["maintenance"] = ["tautulli"]
        else:
            try:
                snapshot = await tautulli.get_activity_snapshot(
                    tautulli_user_id=ctx.user.tautulli_user_id,
                    include_sessions=True,
                    include_identity=True,
                )
                diagnostics["sessions"] = snapshot["sessions"]
                diagnostics["server_load"] = snapshot["server_load"]
            except ServiceMaintenanceError as exc:
                log.debug(
                    "prepare_contact_owner skipped Tautulli diagnostics (maintenance mode): %s",
                    exc,
                )
                diagnostics["sessions"] = []
                diagnostics["maintenance"] = ["tautulli"]
            except IntegrationError as exc:
                log_integration_failure(
                    log,
                    "prepare_contact_owner failed to load Tautulli diagnostics",
                    exc,
                    service="tautulli",
                )
                meta = extract_degradation_metadata(exc, service_label="Tautulli")
                diagnostics["sessions"] = []
                diagnostics["degraded"] = {"tautulli": meta.reason}
                if meta.retry_after is not None:
                    diagnostics["retry_after"] = meta.retry_after

    severity = "ok"
    for session in diagnostics.get("sessions", []):
        level = (session.get("diagnosis") or {}).get("severity", "ok")
        if level == "problem":
            severity = "problem"
            break
        if level == "degraded":
            severity = "degraded"

    transcript_lines: list[str] = []
    if ctx.conversation_id:
        with ctx.db_session() as s:
            msgs = s.exec(
                select(Message)
                .where(Message.conversation_id == ctx.conversation_id)
                .order_by(col(Message.id).desc())
                .limit(6)
            ).all()
        transcript_lines.extend(
            f"{m.role.value}: {m.content[:150]}" for m in reversed(msgs)
        )
    if ctx.pending_user_message and ctx.pending_user_message.strip():
        transcript_lines.append(f"user: {ctx.pending_user_message[:150]}")
    transcript = "\n".join(transcript_lines[-6:]) if transcript_lines else None

    confirm_label = (
        f"Αποστολή στον {settings.owner_display_name}"
        if ctx.locale == "el"
        else f"Send to {settings.owner_display_name}"
    )
    return {
        "confirmation": {
            "kind": "contact_owner",
            "summary": summary,
            "severity": severity,
            "diagnostics": diagnostics,
            "transcript": transcript,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT say the owner has been contacted yet.",
        ),
    }


async def prepare_request_subtitles(
    ctx: ToolContext,
    title: str,
    media_type: str | None = None,
    year: int | None = None,
    season: int | None = None,
    episodes: list[int] | None = None,
    retranslate: bool = False,
) -> dict:
    """Work out exactly what a subtitle request would cover, for the card.

    Read-only. The card lists only episodes that will actually be worked on, so
    the click that follows never asks Omnisub for something already there — or,
    for a retranslation, for something that cannot be redone.
    """
    if not omnisub.configured:
        return _SUBTITLES_OFF

    items, lookup_error, attach_partial = await _resolve_subtitle_library_titles(
        ctx, title, media_type, year
    )
    if lookup_error is not None:
        return lookup_error
    if not items:
        return {
            "error": (
                f"'{title}' is not on the server with a downloaded file yet, so no subtitles "
                "can be made for it. Do NOT call check_subtitles or request_subtitles again; "
                "offer to request the title itself first."
            )
        }
    item = items[0]
    if item["media_type"] == "movie":
        season = None
        episodes = None
    retranslate = bool(retranslate)
    confirm_label = (
        ("Νέα μετάφραση" if ctx.locale == "el" else "Translate again")
        if retranslate
        else ("Ναι, φτιάξε τους" if ctx.locale == "el" else "Make subtitles")
    )
    card_item = {k: item.get(k) for k in ("media_type", "title", "year", "tmdb_id", "tvdb_id", "poster")}
    sent_note = _confirm_note(
        confirm_label,
        "Do NOT say the subtitles are being made yet, and do NOT call any further tools.",
    )

    if item["media_type"] == "show" and season is None:
        downloaded = [s for s in item["seasons"] if s["episode_file_count"]]
        if len(downloaded) == 1:
            season = downloaded[0]["season"]
        else:
            whole = await _prepare_whole_show(
                item, card_item, retranslate, sent_note, confirm_label, locale=ctx.locale
            )
            return whole if "error" in whole else attach_partial(whole)

    try:
        result = await subtitles.lookup(item, season, episodes or None)
    except OmnisubError as exc:
        return _subtitle_error(exc, ctx.locale)
    rows = result.get("episodes") or []
    base = {
        "kind": "request_subtitles",
        "item": card_item,
        "season": season if item["media_type"] == "show" else None,
        "language": result.get("language") or omnisub.language,
    }

    if retranslate:
        redo = [e for e in rows if subtitles.retranslatable(e)]
        gaps = [e for e in rows if e.get("state") == "requestable"]
        if not redo:
            ep_summary = _summarize_subtitle_rows(_subtitle_rows(result))
            return attach_partial(
                {
                    "nothing_to_redo": True,
                    "title": item["title"],
                    **ep_summary,
                    "note": (
                        "None of these can be translated again — explain why from each "
                        "episode's status (no English subtitle to start from, or no Greek yet: "
                        "then a normal request fits). Do not say a request was made."
                    ),
                }
            )
        chosen = redo + gaps
        numbers = sorted(e["episode"] for e in chosen if e.get("episode") is not None)
        skipped = Counter(e.get("state") for e in rows if e not in chosen)
        return attach_partial(
            {
                "confirmation": {
                    **base,
                    "episodes": numbers or None,
                    "retranslate": True,
                    "skipped": dict(skipped),
                    "redo": len(redo),
                    "gaps": len(gaps),
                    "replaces_other": sum(1 for e in redo if e.get("origin") == "other"),
                    "beside_embedded": sum(1 for e in redo if e.get("origin") == "embedded"),
                },
                "confirm_button_label": confirm_label,
                "will_retranslate": len(redo),
                "will_also_fill": len(gaps),
                "note": sent_note,
            }
        )

    requestable = [e for e in rows if e.get("state") == "requestable"]
    if not requestable:
        ep_summary = _summarize_subtitle_rows(_subtitle_rows(result))
        out: dict[str, Any] = {
            "nothing_to_request": True,
            "title": item["title"],
            **ep_summary,
            "note": (
                "Nothing here can be requested — explain why from each episode's "
                "status. Do not say a request was made."
            ),
        }
        available = [e for e in rows if e.get("state") == "available"]
        if available:
            out["already_available"] = True
            out["can_redo"] = any(subtitles.retranslatable(e) for e in available)
            out["note"] = (
                "They already have Greek subtitles: say so and where they came from. "
                "Ask whether something is wrong with them. Only if they say the "
                "translation is bad, and can_redo is true, offer a new translation "
                "(request_subtitles with retranslate=true). If the problem is timing, "
                "walk them through the subtitle offset instead. Do not say a request was made."
            )
        return attach_partial(out)

    skipped = Counter(e.get("state") for e in rows if e.get("state") != "requestable")
    numbers = [e["episode"] for e in requestable if e.get("episode") is not None]
    return attach_partial(
        {
            "confirmation": {**base, "episodes": numbers or None, "skipped": dict(skipped)},
            "confirm_button_label": confirm_label,
            "will_request": len(requestable),
            "note": sent_note,
        }
    )


async def _prepare_whole_show(
    item: dict,
    card_item: dict,
    retranslate: bool,
    sent_note: str,
    confirm_label: str = "Make subtitles",
    *,
    locale: str = "en",
) -> dict:
    """The card for every season of a show at once."""
    try:
        plan = await subtitles.show_plan(item, retranslate)
    except OmnisubError as exc:
        return _subtitle_error(exc, locale)
    if not plan:
        return {
            "nothing_to_request": True,
            "title": item["title"],
            "already_available": not retranslate,
            "note": (
                "Every downloaded episode already has Greek subtitles. Say so; if they "
                "say those are bad, offer a new translation (retranslate=true)."
                if not retranslate
                else "Nothing of this show is downloaded, so nothing can be translated again."
            ),
        }
    total = sum(p["episodes"] for p in plan)
    return {
        "confirmation": {
            "kind": "request_subtitles",
            "item": card_item,
            "season": None,
            "episodes": None,
            "whole_show": True,
            "retranslate": retranslate,
            "seasons": [{"season": p["season"], "episodes": p["episodes"]} for p in plan],
            "total": total,
            "language": omnisub.language,
            "skipped": {},
        },
        "confirm_button_label": confirm_label,
        "seasons": len(plan),
        "episodes": total,
        "note": sent_note + (
            " For a retranslation the exact list is settled when it starts; episodes with "
            "nothing to translate from keep their current subtitles." if retranslate else ""
        ),
    }


async def prepare_fix_subtitle_timing(
    ctx: ToolContext,
    title: str,
    direction: str,
    amount_ms: int,
    media_type: str | None = None,
    year: int | None = None,
    season: int | None = None,
    episode: int | None = None,
) -> dict:
    """Check there is a Greek subtitle file to move, and build the card."""
    if not omnisub.configured:
        return _SUBTITLES_OFF
    if direction not in ("early", "late"):
        return {"error": "direction must be 'early' or 'late' — ask which it was."}
    try:
        amount = abs(int(amount_ms))
    except (TypeError, ValueError):
        amount = 0
    if not 50 <= amount <= 60_000:
        return {"error": "Ask how far off they were — between 0.05 and 60 seconds."}

    items, lookup_error, attach_partial = await _resolve_subtitle_library_titles(
        ctx, title, media_type, year
    )
    if lookup_error is not None:
        return lookup_error
    if not items:
        return {"error": f"'{title}' is not on the server."}
    item = items[0]
    if item["media_type"] == "show" and (season is None or episode is None):
        return attach_partial(
            {"error": "Ask which season and episode — a timing fix is for one episode at a time."}
        )

    try:
        result = await subtitles.lookup(item, season, [episode] if item["media_type"] == "show" else None)
    except OmnisubError as exc:
        return _subtitle_error(exc, ctx.locale)
    entry = next(iter(result.get("episodes") or []), None)
    if not entry or entry.get("state") != "available" or str(entry.get("detail") or "").startswith("embedded_"):
        return attach_partial(
            {
                "error": (
                    "There is no Greek subtitle file next to this video to move (subtitles inside "
                    "the video file can't be shifted). The player's offset still works for them."
                )
            }
        )

    confirm_label = "Διόρθωση για όλους" if ctx.locale == "el" else "Fix for everyone"
    return attach_partial(
        {
            "confirmation": {
                "kind": "fix_subtitle_timing",
                "item": {k: item.get(k) for k in ("media_type", "title", "year", "tmdb_id", "tvdb_id", "poster")},
                "season": season if item["media_type"] == "show" else None,
                "episode": episode if item["media_type"] == "show" else None,
                "direction": direction,
                "amount_ms": amount,
            },
            "confirm_button_label": confirm_label,
            "note": _confirm_note(
                confirm_label,
                "After confirming, the subtitles move for everyone, so they should set the player's offset back to 0.",
            ),
        }
    )


# --------------------------------------------------------------------------
# Write tools — phase 2: execute, only after an explicit user click
# --------------------------------------------------------------------------

async def execute_request_media(ctx: ToolContext, choice: dict) -> dict:
    """Add the chosen title to the user's own Plex watchlist.

    Pulsarr ingests the watchlist and applies the owner's routing rules, quotas
    and approval workflow — none of which is duplicated here.
    """
    el = ctx.locale == "el"
    if ctx.user.role != Role.ADMIN and not getattr(ctx.user, "can_request", True):
        owner = settings.owner_display_name
        return confirm_permanent_error(
            f"Τα αιτήματα είναι απενεργοποιημένα για τον λογαριασμό σου. Μίλα με τον {owner}."
            if el
            else f"Media requests are disabled on your account. Contact {owner}."
        )

    token = ctx.plex_token()
    if not token:
        return confirm_permanent_error(
            "Ο λογαριασμός σου στο Plex δεν είναι πια συνδεδεμένος. Κάνε ξανά σύνδεση."
            if el
            else "Your Plex account is no longer linked. Please sign in again."
        )

    rating_key = str(choice.get("rating_key") or "")
    title = str(choice.get("title") or "Unknown")
    if not rating_key:
        return confirm_permanent_error(
            "Αυτή η επιλογή δεν ήταν έγκυρη."
            if el
            else "That selection was not valid."
        )

    outcome = await submit_watchlist_request(
        ctx.user,
        ctx.session,
        rating_key=rating_key,
        title=title,
        media_type=str(choice.get("media_type") or "movie"),
        plex_token=token,
        year=choice.get("year"),
        thumb=choice.get("thumb"),
        availability_checker=None,
        record_error_audit=True,
        detail_note=None,
        refresh_audit=False,
    )

    if not outcome["ok"]:
        return confirm_retryable_error(
            f"Δεν μπόρεσα να προσθέσω το «{title}» στη watchlist σου. Δοκίμασε ξανά."
            if el
            else f"Could not add {title} to your watchlist. Please try again."
        )

    if outcome["result"] == "completed":
        return {
            "ok": True,
            "title": title,
            "message": (
                f"Καλά νέα! Το «{title}» υπάρχει ήδη στη βιβλιοθήκη του server και "
                "μπορείς να το δεις τώρα στο Plex. Το πρόσθεσα και στη watchlist σου "
                "για να το βρίσκεις εύκολα."
                if el
                else (
                    f"Great news! {title} is already downloaded and available in the "
                    "server library on Plex. It has also been added to your watchlist "
                    "so you can easily find it."
                )
            ),
        }

    msg = (
        f"Το «{title}» μπήκε στη watchlist σου στο Plex. Ο server παίρνει αυτόματα "
        "ό,τι υπάρχει εκεί — θα το δεις να εμφανίζεται μόλις βρεθεί και κατέβει."
        if el
        else (
            f"{title} has been added to your Plex watchlist. The server picks up "
            "watchlist items automatically — you will see it appear once it has "
            "been found and downloaded."
        )
    )

    limit_summary = outcome["limit_summary"]
    if outcome["quota_exceeded"]:
        meter = _pick_exceeded_meter(limit_summary, choice.get("media_type"))
        reset_date = meter.get("reset_date")
        reset_hint_el = f" (ή όταν ανανεωθεί το όριο στις {reset_date})" if reset_date else ""
        reset_hint_en = f" (or when your limit resets on {reset_date})" if reset_date else ""
        msg += (
            f" Σημείωση: έχεις φτάσει το όριο αιτημάτων σου, οπότε θα περιμένει στη watchlist "
            f"μέχρι να δεις όσα έχεις ήδη ή να αφαιρέσεις κάποιο{reset_hint_el}."
            if el
            else (
                f" Note: you have reached your request limit, so it will wait on your watchlist "
                f"until you watch existing watchlisted items or remove one{reset_hint_en}."
            )
        )

    return {
        "ok": True,
        "title": title,
        "message": msg,
    }


async def execute_remove_from_watchlist(ctx: ToolContext, payload: dict) -> dict:
    """Remove a confirmed title from the user's own Plex watchlist."""
    el = ctx.locale == "el"
    token = ctx.plex_token()
    if not token:
        return confirm_permanent_error(
            "Ο λογαριασμός σου στο Plex δεν είναι πια συνδεδεμένος. Κάνε ξανά σύνδεση."
            if el
            else "Your Plex account is no longer linked. Please sign in again."
        )

    rating_key = str(payload.get("rating_key") or "")
    title = str(payload.get("title") or "Unknown")
    if not rating_key:
        return confirm_permanent_error(
            "Αυτή η επιλογή δεν ήταν έγκυρη."
            if el
            else "That selection was not valid."
        )

    try:
        await remove_watchlist_request(
            ctx.user,
            ctx.session,
            rating_key=rating_key,
            plex_token=token,
            title=title,
            preserve_terminal_external_id_audits=False,
            cache_targets=("get_user_watchlist", "get_quota_status"),
            refresh_quota=False,
        )
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("Watchlist remove failed for %s: %s", title, exc)
        return confirm_retryable_error(
            f"Δεν μπόρεσα να αφαιρέσω το «{title}» από τη watchlist σου. Δοκίμασε ξανά."
            if el
            else f"Could not remove {title} from your watchlist. Please try again."
        )

    return {
        "ok": True,
        "title": title,
        "message": (
            f"Το «{title}» αφαιρέθηκε από τη watchlist σου στο Plex."
            if el
            else f"{title} has been removed from your Plex watchlist."
        ),
    }


async def execute_rescue_leaving_soon(ctx: ToolContext, payload: dict) -> dict:
    """Exclude a confirmed Leaving Soon title from Maintainerr deletion and log audit."""
    el = ctx.locale == "el"
    ms_id = str(payload.get("media_server_id") or "").strip()
    coll_id = payload.get("collection_id")
    title = str(payload.get("title") or "Unknown")
    media_type = payload.get("media_type")

    if not ms_id or not coll_id:
        return confirm_permanent_error(
            "Αυτή η επιλογή δεν ήταν έγκυρη."
            if el
            else "That selection was not valid."
        )

    try:
        await maintainerr.rescue_item(ms_id, int(coll_id))
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning("Maintainerr rescue failed for %s: %s", title, exc)
        return confirm_retryable_error(
            f"Δεν μπόρεσα να σώσω το «{title}» αυτή τη στιγμή. Δοκίμασε ξανά."
            if el
            else f"Could not rescue {title} right now. Please try again."
        )

    meta_json = json.dumps(
        {"media_server_id": ms_id, "collection_id": int(coll_id)},
        ensure_ascii=False,
    )
    with ctx.db_session() as db_session:
        db_session.add(
            SharedMutationAudit(
                user_id=ctx.user.id or 0,
                kind="maintainerr_rescue",
                title=title,
                media_type=str(media_type) if media_type else None,
                detail_json=meta_json,
                revert_data_json=meta_json,
            )
        )
        db_session.commit()

    return {
        "ok": True,
        "message": (
            f"Το «{title}» σώθηκε και δεν θα διαγραφεί από το Plex."
            if el
            else f"“{title}” has been rescued and will stay on Plex."
        ),
    }


async def execute_request_subtitles(ctx: ToolContext, payload: dict) -> dict:
    """File the confirmed subtitle request (a season, episodes, a movie or a whole show)."""
    item = payload.get("item") or {}
    retranslate = bool(payload.get("retranslate"))
    # Domain exceptions (SubtitleError, OmnisubError, transient service errors)
    # propagate to execute_confirmation's centralized classifier.
    if payload.get("whole_show"):
        rows, responses = await subtitles.submit_show(None, ctx.user, item, retranslate)
        message = subtitles.show_outcome_message(rows, responses, ctx.locale)
    else:
        row, response = await subtitles.submit(
            None, ctx.user, item, payload.get("season"), payload.get("episodes"), retranslate,
        )
        message = subtitles.outcome_message(row, response, ctx.locale)

    from app import push

    return {"ok": True, "message": message, "offer_push": not push.has_subscriptions(ctx.user.id or 0)}


async def execute_fix_subtitle_timing(ctx: ToolContext, payload: dict) -> dict:
    """Move the confirmed episode's Greek subtitles for everyone."""
    el = ctx.locale == "el"
    item = payload.get("item") or {}
    amount = int(payload.get("amount_ms") or 0)
    # Subtitles that came early are shown later, and the other way round.
    offset = amount if payload.get("direction") == "early" else -amount
    # Domain exceptions (SubtitleError, OmnisubError, transient service errors)
    # propagate to execute_confirmation's centralized classifier.
    await subtitles.shift_timing(item, payload.get("season"), payload.get("episode"), offset)

    when = "αργότερα" if offset > 0 else "νωρίτερα"
    when_en = "later" if offset > 0 else "earlier"
    span = subtitles.format_offset(offset, ctx.locale)
    season = payload.get("season")
    episode = payload.get("episode")
    title = str(item.get("title") or "?")
    media_type = str(item.get("media_type") or ("show" if season is not None else "movie"))
    label = subtitles.episode_label({"season": season, "episode": episode})
    scope = f" ({label})" if label else ""

    detail = {
        "direction": payload.get("direction"),
        "amount_ms": amount,
        "offset_ms": offset,
        "season": season,
        "episode": episode,
        "scope": label or None,
        "username": ctx.user.username,
    }
    revert_data = {
        "offset_ms": offset,
        "item": {
            "media_type": media_type,
            "title": title,
            "year": item.get("year"),
            "tmdb_id": item.get("tmdb_id"),
            "tvdb_id": item.get("tvdb_id"),
        },
        "season": season,
        "episode": episode,
    }
    with ctx.db_session() as db_session:
        db_session.add(
            SharedMutationAudit(
                user_id=ctx.user.id or 0,
                kind="subtitle_timing",
                title=title,
                media_type=media_type,
                detail_json=json.dumps(detail, ensure_ascii=False, default=str),
                revert_data_json=json.dumps(revert_data, ensure_ascii=False, default=str),
            )
        )
        db_session.commit()

    log.info("Timing fix %+d ms on %s%s by %s", offset, title, scope, ctx.user.username)
    return {
        "ok": True,
        "message": (
            f"Έγινε: οι υπότιτλοι του «{title}»{scope} εμφανίζονται πλέον {span} {when}, για όλους. "
            "Βάλε ξανά τη μετατόπιση υποτίτλων του player στο 0 — αν το Plex δείχνει ακόμα την "
            "παλιά εκδοχή, κλείσε και ξανάνοιξε το επεισόδιο."
            if el
            else (
                f"Done: the subtitles of {title}{scope} now appear {span} {when_en}, for everyone. "
                "Set the player's subtitle offset back to 0 — if Plex still shows the old timing, "
                "close and reopen the episode."
            )
        ),
    }


async def execute_contact_owner(ctx: ToolContext, payload: dict) -> dict:
    from app import push
    from app.integrations.discord import discord

    summary = str(payload.get("summary") or "").strip() or "No description given."
    diagnostics = payload.get("diagnostics") or {}
    severity = str(payload.get("severity") or "ok")

    delivered = False
    if discord.configured:
        try:
            await discord.send_escalation(
                username=ctx.user.username,
                summary=summary,
                severity=severity,
                diagnostics=diagnostics,
                transcript=payload.get("transcript"),
            )
            delivered = True
        except TRANSIENT_SERVICE_ERRORS as exc:
            log_integration_failure(log, "Discord escalation deferred", exc, service="discord")
            # Still recorded below, so the report survives in the admin panel.
        except IntegrationError as exc:
            log.error("Discord escalation failed: %s", sanitize_error_message(exc))
            # Still recorded below, so the report survives in the admin panel.

    escalation = Escalation(
        user_id=ctx.user.id or 0,
        conversation_id=ctx.conversation_id,
        summary=summary,
        context_json=json.dumps(diagnostics, ensure_ascii=False, default=str),
    )
    with ctx.db_session() as db_session:
        db_session.add(escalation)
        db_session.commit()
        db_session.refresh(escalation)
        escalation_id = escalation.id

    try:
        await push.notify_admins(
            template_key="admin_escalation",
            body=summary[:180],
            url="/admin",
            tag=f"escalation-{escalation_id or 'new'}",
            username=ctx.user.username,
        )
    except Exception as exc:  # noqa: BLE001 - best-effort admin push
        log.warning("Admin push notification failed for escalation: %s", exc)

    owner = settings.owner_display_name
    # Saying "notified" when the webhook just failed leaves someone
    # waiting for a reply that was never requested. The report is safe either
    # way — it is in the admin panel — so say which of the two happened.
    if delivered:
        message = (
            f"✓ Ο {owner} ενημερώθηκε και θα το κοιτάξει σύντομα!"
            if ctx.locale == "el"
            else f"✓ {owner} has been notified and will look into it shortly!"
        )
    elif not discord.configured:
        message = (
            f"✓ Η αναφορά σου καταγράφηκε στο hub και θα τη δει ο {owner}."
            if ctx.locale == "el"
            else f"✓ Your report has been saved in the hub and {owner} will see it."
        )
    else:
        message = (
            f"✓ Η αναφορά σου καταγράφηκε και θα την δει ο {owner}. Η αυτόματη ειδοποίηση δεν έφυγε, οπότε μπορεί να αργήσει λίγο παραπάνω."
            if ctx.locale == "el"
            else (
                f"✓ Your report has been saved and {owner} will see it. The automatic "
                "notification did not go through, so it may take a little longer "
                "than usual."
            )
        )

    return {"ok": True, "message": message}


# --------------------------------------------------------------------------
# Admin tools (strictly Role.ADMIN only)
# --------------------------------------------------------------------------

_ADMIN_EXEC_ERROR_MESSAGES: dict[str, tuple[str, str]] = {
    "admin_required": (
        "Admin access required.",
        "Απαιτούνται δικαιώματα διαχειριστή.",
    ),
    "approval_action_failed": (
        "Could not apply the approval decision in Pulsarr.",
        "Δεν ήταν δυνατή η εφαρμογή της απόφασης στο Pulsarr.",
    ),
    "approval_not_found": (
        "That approval request could not be found.",
        "Αυτό το αίτημα έγκρισης δεν βρέθηκε.",
    ),
    "arr_not_configured": (
        "Radarr and Sonarr are not configured on this server.",
        "Τα Radarr και Sonarr δεν έχουν ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "arr_queue_load_failed": (
        "Could not load the Radarr/Sonarr download queue right now.",
        "Δεν ήταν δυνατή η φόρτωση της ουράς Radarr/Sonarr αυτή τη στιγμή.",
    ),
    "blocklist_failed": (
        "Could not blocklist the stuck download and start a new search.",
        "Δεν ήταν δυνατό το μπλοκάρισμα της λήψης και η νέα αναζήτηση.",
    ),
    "escalation_id_required": (
        "The escalation ID is missing.",
        "Λείπει το αναγνωριστικό της αναφοράς.",
    ),
    "escalation_not_found": (
        "That escalation report could not be found.",
        "Αυτή η αναφορά δεν βρέθηκε.",
    ),
    "invalid_approval_payload": (
        "The approval request details are invalid.",
        "Τα στοιχεία του αιτήματος έγκρισης δεν είναι έγκυρα.",
    ),
    "invalid_escalation_status": (
        "The selected escalation status is invalid.",
        "Η επιλεγμένη κατάσταση αναφοράς δεν είναι έγκυρη.",
    ),
    "invite_action_required": (
        "Select at least one action (Plex invite or welcome email).",
        "Επίλεξε τουλάχιστον μία ενέργεια (πρόσκληση Plex ή email καλωσορίσματος).",
    ),
    "invite_email_required": (
        "A valid email address is required to send the welcome guide.",
        "Απαιτείται έγκυρο email για να σταλεί ο οδηγός καλωσορίσματος.",
    ),
    "invite_identifier_required": (
        "Enter a Plex username or email address.",
        "Συμπλήρωσε ένα Plex username ή email.",
    ),
    "mutation_already_reverted": (
        "This change has already been reverted.",
        "Αυτή η αλλαγή έχει ήδη επαναφερθεί.",
    ),
    "mutation_id_required": (
        "The audit record ID is missing.",
        "Λείπει το αναγνωριστικό της καταγραφής αλλαγής.",
    ),
    "mutation_missing_offset": (
        "This audit record is missing the timing offset needed to revert.",
        "Λείπουν τα δεδομένα χρονισμού που χρειάζονται για την επαναφορά.",
    ),
    "mutation_not_found": (
        "That mutation audit record could not be found.",
        "Αυτή η καταγραφή αλλαγής δεν βρέθηκε.",
    ),
    "mutation_revert_unsupported": (
        "Automatic revert is not supported for this change type.",
        "Η αυτόματη επαναφορά δεν υποστηρίζεται για αυτόν τον τύπο αλλαγής.",
    ),
    "omnisub_not_configured": (
        "Omnisub is not configured on this server.",
        "Το Omnisub δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "plex_invite_failed": (
        "Could not send the Plex invitation right now.",
        "Δεν ήταν δυνατή η αποστολή της πρόσκλησης Plex αυτή τη στιγμή.",
    ),
    "plex_invite_invalid": (
        "The Plex invitation request was rejected. Check the username or email.",
        "Η πρόσκληση Plex απορρίφθηκε. Έλεγξε το username ή το email.",
    ),
    "plex_user_not_found": (
        "No Plex user was found with that username or email.",
        "Δεν βρέθηκε χρήστης Plex με αυτό το username ή email.",
    ),
    "pulsarr_not_configured": (
        "Pulsarr is not configured on this server.",
        "Το Pulsarr δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "qbittorrent_action_failed": (
        "The qBittorrent action could not be completed.",
        "Η ενέργεια στο qBittorrent δεν ολοκληρώθηκε.",
    ),
    "qbittorrent_not_configured": (
        "qBittorrent is not configured on this server.",
        "Το qBittorrent δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "queue_item_missing_id": (
        "This download is missing its Radarr/Sonarr queue details.",
        "Λείπουν τα στοιχεία ουράς Radarr/Sonarr για αυτή τη λήψη.",
    ),
    "queue_item_not_found": (
        "No matching item was found in the download queue.",
        "Δεν βρέθηκε αντίστοιχη εγγραφή στην ουρά λήψεων.",
    ),
    "radarr_not_configured": (
        "Radarr is not configured on this server.",
        "Το Radarr δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "sonarr_not_configured": (
        "Sonarr is not configured on this server.",
        "Το Sonarr δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή.",
    ),
    "subtitle_revert_failed": (
        "Could not revert the subtitle timing shift.",
        "Δεν ήταν δυνατή η επαναφορά του χρονισμού υποτίτλων.",
    ),
    "torrent_target_required": (
        "A torrent hash or matching download title is required.",
        "Απαιτείται hash ή αντίστοιχος τίτλος λήψης.",
    ),
    "welcome_email_failed": (
        "Could not send the welcome email right now.",
        "Δεν ήταν δυνατή η αποστολή του email καλωσορίσματος αυτή τη στιγμή.",
    ),
}


def _admin_exec_error(
    locale: str,
    error_code: str,
    *,
    retryable: bool = False,
    error_params: dict[str, Any] | None = None,
    message: str | None = None,
) -> dict[str, Any]:
    en_msg, el_msg = _ADMIN_EXEC_ERROR_MESSAGES.get(
        error_code,
        ("Something went wrong. Please try again.", "Κάτι πήγε στραβά. Δοκίμασε ξανά."),
    )
    resolved_msg = message or (el_msg if locale == "el" else en_msg)
    extra: dict[str, Any] = {"error_code": error_code}
    if error_params:
        extra["error_params"] = error_params
    return confirm_error(resolved_msg, retryable=retryable, **extra)


def _admin_ops_exec_error(locale: str, exc: AdminOpsError) -> dict[str, Any]:
    """Map an Owner Ops service error to a structured, localized confirmation error."""
    mapped = build_integration_exec_error(exc, locale, error_code=exc.error_code)
    if mapped is not None:
        return mapped
    retryable = is_admin_ops_error_retryable(exc)
    if exc.error_code:
        return _admin_exec_error(
            locale,
            exc.error_code,
            retryable=retryable,
            error_params=exc.error_params or None,
        )
    return confirm_error(exc.public_message, retryable=retryable)


def _admin_denied_execute(locale: str = "en") -> dict[str, Any]:
    return confirm_permanent_error(
        "Απαιτούνται δικαιώματα διαχειριστή."
        if locale == "el"
        else "Admin access required.",
        error="Admin access required.",
        error_code="admin_required",
    )


async def admin_get_live_sessions(ctx: ToolContext) -> dict:
    """Return every live Plex stream via Tautulli with user identity."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}
    try:
        res = await admin_ops.get_live_sessions()
    except AdminOpsError as exc:
        return build_integration_tool_error(exc, ctx.locale, prefix="Stream monitoring failed")

    if res.get("maintenance"):
        return build_maintenance_tool_result("tautulli", ctx.locale)

    if not res["available"]:
        return res

    sessions = res["sessions"]
    load = res["server_load"]
    transcoding_count = sum(
        1 for s in sessions if (s.get("diagnosis") or {}).get("is_transcoding")
    )
    _max_admin_sessions = 20
    ordered_for_llm = sorted(
        sessions,
        key=lambda s: (
            0 if (s.get("diagnosis") or {}).get("severity") == "problem" else
            1 if (s.get("diagnosis") or {}).get("is_transcoding") else 2
        ),
    )
    compact_sessions = [
        _compact_playback_session(s, is_admin=True)
        for s in ordered_for_llm[:_max_admin_sessions]
    ]
    out: dict[str, Any] = {
        "available": True,
        "active_count": len(sessions),
        "transcoding_count": transcoding_count,
        "server_load": load,
        "sessions": compact_sessions,
        "_widgets": [
            {
                "kind": "admin_sessions",
                "sessions": sessions,
                "server_load": load,
            }
        ],
    }
    if len(sessions) > _max_admin_sessions:
        out["omitted_sessions_count"] = len(sessions) - _max_admin_sessions
    return out


async def admin_get_server_health(ctx: ToolContext) -> dict:
    """Unified server health snapshot: services, disks, Arr health, and admin counts."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    health = await admin_ops.get_server_health(
        ctx.session,
        include_activity=False,
    )
    services = health["services"]
    disks = health["disks"]
    arr_health = health["arr_health"]
    degraded = health.get("degraded") or {}
    counts = {
        "open_escalations": health["open_escalations"],
        "unresolved_escalations": health["unresolved_escalations"],
        "pending_approvals": health["pending_approvals"],
        "stuck_downloads": health["stuck_downloads"],
        "needs_owner_downloads": health["needs_owner_downloads"],
    }
    compact_services: dict[str, Any] = {}
    healthy_services_count = 0
    unhealthy_services: list[str] = []
    for svc_name, svc_info in services.items():
        if not isinstance(svc_info, dict):
            compact_services[svc_name] = svc_info
            continue
        if svc_info.get("configured") is False:
            continue
        compact_services[svc_name] = {
            k: v
            for k, v in svc_info.items()
            if k != "checked_at"
            and not (k in {"error", "error_code", "status_code", "latency_ms"} and v is None)
            and not (
                k == "circuit_breaker"
                and isinstance(v, dict)
                and v.get("state") == "closed"
                and v.get("failures") == 0
            )
        }
        if "reachable" in svc_info:
            is_healthy = bool(svc_info.get("reachable")) and not bool(
                svc_info.get("maintenance")
            )
        elif "ok" in svc_info:
            is_healthy = bool(svc_info.get("ok"))
        else:
            is_healthy = not bool(svc_info.get("error"))
        if is_healthy:
            healthy_services_count += 1
        else:
            unhealthy_services.append(svc_name)

    _max_arr_warnings = 5
    compact_arr_health: dict[str, Any] = {}
    for arr_source in ("radarr", "sonarr"):
        raw_warnings = arr_health.get(arr_source)
        warning_list = raw_warnings if isinstance(raw_warnings, list) else []
        compact_arr_health[arr_source] = [
            {
                k: v
                for k, v in w.items()
                if k != "wiki_url" and v is not None
            }
            if isinstance(w, dict)
            else w
            for w in warning_list[:_max_arr_warnings]
        ]
        if warning_list:
            compact_arr_health[f"{arr_source}_total"] = len(warning_list)
        if len(warning_list) > _max_arr_warnings:
            compact_arr_health[f"{arr_source}_truncated"] = True
    if arr_health.get("degraded"):
        compact_arr_health["degraded"] = arr_health["degraded"]
    if isinstance(arr_health.get("status"), dict):
        compact_arr_health["status"] = arr_health["status"]

    return {
        "services": compact_services,
        "healthy_services_count": healthy_services_count,
        "unhealthy_services": unhealthy_services,
        "disks": disks,
        "arr_health": compact_arr_health,
        "counts": counts,
        "degraded": degraded,
        "_widgets": [
            {
                "kind": "admin_health",
                "services": services,
                "disks": disks,
                "arr_health": arr_health,
                "counts": counts,
                "degraded": degraded,
            }
        ],
    }


async def admin_get_pulsarr_approvals(
    ctx: ToolContext,
    status: str | None = None,
) -> dict:
    """List Pulsarr approval requests (pending by default, or filtered by status)."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}
    try:
        res = await admin_ops.get_pulsarr_approvals(status=status, include_stats=False)
    except AdminOpsError as exc:
        return build_integration_tool_error(
            exc,
            ctx.locale,
            prefix="Could not load Pulsarr approvals",
        )

    if not res["configured"]:
        return {
            "configured": False,
            "count": 0,
            "items": [],
            "_widgets": [{"kind": "admin_approvals", "configured": False, "items": []}],
        }

    if res.get("maintenance"):
        return build_maintenance_tool_result("pulsarr", ctx.locale)

    _max_approvals = 15
    items = [item for item in res["approvals"] if isinstance(item, dict)]
    truncated = len(items) > _max_approvals
    compact_items = [
        _strip_none(
            {
                "id": it.get("id") or it.get("request_id"),
                "title": it.get("title"),
                "media_type": it.get("media_type"),
                "username": it.get("username") or it.get("requester"),
                "status": it.get("status") or (status or "pending"),
                "reason": _truncate_text(it.get("reason"), 90),
                "notes": _truncate_text(it.get("notes"), 60),
                "created_at": it.get("created_at"),
            }
        )
        for it in items[:_max_approvals]
    ]
    out_approvals: dict[str, Any] = {
        "configured": True,
        "status": status or "pending",
        "count": len(items),
        "items": compact_items,
        "_widgets": [
            {
                "kind": "admin_approvals",
                "configured": True,
                "items": items,
            }
        ],
    }
    if truncated:
        out_approvals["truncated"] = True
    return out_approvals


async def prepare_admin_review_pulsarr_approval(
    ctx: ToolContext,
    request_id: str,
    decision: str,
    notes: str | None = None,
) -> dict:
    """Prepare a confirmation card to approve or reject a Pulsarr approval request."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}
    if not pulsarr.configured:
        return {"error": "Pulsarr is not configured on this server."}

    clean_id = str(request_id or "").strip()
    if not clean_id:
        return {"error": "request_id is required."}

    norm_decision = (decision or "").strip().lower()
    if norm_decision in {"approve", "approved"}:
        norm_decision = "approve"
    elif norm_decision in {"reject", "rejected", "deny", "denied"}:
        norm_decision = "reject"
    else:
        return {"error": "decision must be 'approve' or 'reject'."}

    el = ctx.locale == "el"
    matched: dict[str, Any] | None = None
    try:
        pending = await pulsarr.get_all_pending_approvals()
        for it in pending or []:
            if isinstance(it, dict) and str(it.get("id") or it.get("request_id") or "") == clean_id:
                matched = it
                break
        if matched is None and hasattr(pulsarr, "get_approval_requests"):
            all_reqs = await pulsarr.get_approval_requests()
            for it in all_reqs or []:
                if isinstance(it, dict) and str(it.get("id") or it.get("request_id") or "") == clean_id:
                    matched = it
                    break
    except TRANSIENT_SERVICE_ERRORS:
        raise
    except IntegrationError as exc:
        log.warning(
            "prepare_admin_review_pulsarr_approval lookup failed for %s: %s",
            clean_id,
            sanitize_error_message(exc),
        )
        return {
            "ok": False,
            "error": (
                "Δεν ήταν δυνατή η φόρτωση των αιτημάτων έγκρισης από το Pulsarr αυτή τη στιγμή."
                if el
                else "Could not load approval requests from Pulsarr right now."
            ),
            "retryable": True,
        }

    if matched is None:
        return {
            "ok": False,
            "error": (
                f"Δεν βρέθηκε αίτημα έγκρισης με αναγνωριστικό #{clean_id}."
                if el
                else f"No approval request found with ID #{clean_id}."
            ),
            "retryable": False,
        }

    item_title = str(matched.get("title") or f"Request #{clean_id}")
    item_media_type = matched.get("media_type")
    requester = (
        matched.get("username")
        or matched.get("requester")
        or (str(matched.get("user_id")) if matched.get("user_id") is not None else None)
    )
    clean_notes = (notes or "").strip() or None
    if norm_decision == "approve":
        confirm_label = "Έγκριση" if el else "Approve"
    else:
        confirm_label = "Απόρριψη" if el else "Reject"

    return {
        "confirmation": {
            "kind": "admin_review_pulsarr_approval",
            "request_id": clean_id,
            "decision": norm_decision,
            "title": item_title,
            "media_type": item_media_type,
            "requester": requester,
            "notes": clean_notes,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT claim the approval decision has been applied yet.",
        ),
    }


async def execute_admin_review_pulsarr_approval(
    ctx: ToolContext,
    payload: dict,
) -> dict:
    """Apply a confirmed Pulsarr approval or rejection."""
    if ctx.user.role != Role.ADMIN:
        return _admin_denied_execute(ctx.locale)

    el = ctx.locale == "el"
    request_id = str(payload.get("request_id") or "").strip()
    decision = str(payload.get("decision") or "").strip().lower()
    title = str(payload.get("title") or request_id)

    try:
        res = await admin_ops.review_pulsarr_approval(
            request_id,
            decision,  # type: ignore[arg-type]
            notes=payload.get("notes"),
        )
    except AdminOpsError as exc:
        if isinstance(exc.cause, ServiceMaintenanceError):
            log.info(
                "Chat admin %s request %s skipped: %s in maintenance mode",
                decision,
                request_id,
                exc.cause.service,
            )
            return build_integration_exec_error(
                exc,
                ctx.locale,
                error_code=exc.error_code or "approval_action_failed",
            ) or _admin_ops_exec_error(ctx.locale, exc)
        if isinstance(exc.cause, CircuitBreakerOpenError):
            log.info(
                "Chat admin %s request %s deferred: %s circuit breaker open (retry in %ds)",
                decision,
                request_id,
                exc.cause.service,
                exc.cause.retry_after,
            )
            return build_integration_exec_error(
                exc,
                ctx.locale,
                error_code=exc.error_code or "approval_action_failed",
            ) or _admin_ops_exec_error(ctx.locale, exc)
        if exc.cause is not None:
            log.warning(
                "Chat admin %s request %s failed: %s",
                decision,
                request_id,
                exc.cause,
            )
        return _admin_ops_exec_error(ctx.locale, exc)

    if decision == "approve":
        msg = (
            f"✓ Το αίτημα «{title}» εγκρίθηκε."
            if el
            else f"✓ Approved request for {title}."
        )
    else:
        msg = (
            f"✓ Το αίτημα «{title}» απορρίφθηκε."
            if el
            else f"✓ Rejected request for {title}."
        )
    return {
        "ok": True,
        "request_id": request_id,
        "decision": decision,
        "result": res,
        "message": msg,
    }


async def admin_get_all_quotas(ctx: ToolContext) -> dict:
    """Return per-user Pulsarr quota meters and pending-held counts across all Hub users."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    res = await admin_ops.get_quotas()
    if res.get("maintenance"):
        return build_maintenance_tool_result("pulsarr", ctx.locale)
    configured = bool(res.get("configured"))
    raw_users = list(res.get("users") or [])
    breaker_open = bool(res.get("circuit_breaker_open"))
    breaker_retry_after = max(0, int(res.get("retry_after") or 0))
    if breaker_open and not any(isinstance(entry.get("quota"), dict) for entry in raw_users):
        return build_circuit_breaker_tool_result("pulsarr", breaker_retry_after, ctx.locale)
    degraded = res.get("degraded") or {}
    is_degraded = bool(degraded)
    _max_quota_users = 25

    compact_users: list[dict[str, Any]] = []
    unmetered_count = 0
    for entry in raw_users:
        raw_quota = entry.get("quota")
        can_request = bool(entry.get("can_request", True))
        compact_q = _compact_quota(raw_quota) if isinstance(raw_quota, dict) else None
        has_meter = bool(
            compact_q and (compact_q.get("movie") is not None or compact_q.get("show") is not None)
        )
        if configured and not has_meter and can_request:
            if not is_degraded:
                unmetered_count += 1
            continue
        user_item: dict[str, Any] = {"username": entry.get("username")}
        if not can_request:
            user_item["can_request"] = False
        if compact_q is not None:
            user_item["quota"] = compact_q
        compact_users.append(_strip_none(user_item))

    compact_users.sort(
        key=lambda u: (
            0 if (u.get("quota") or {}).get("any_exceeded") else 1,
            0 if u.get("can_request") is False else 1,
            str(u.get("username") or "").lower(),
        )
    )
    truncated = len(compact_users) > _max_quota_users
    out_quotas: dict[str, Any] = {
        "configured": configured,
        "total_users": len(raw_users),
        "count": len(compact_users),
        "users": compact_users[:_max_quota_users],
    }
    if unmetered_count > 0:
        out_quotas["unmetered_users_count"] = unmetered_count
    if degraded:
        out_quotas["degraded"] = dict(degraded)
    if breaker_open:
        out_quotas["circuit_breaker_open"] = True
        out_quotas["retryable"] = True
        out_quotas["retry_after"] = breaker_retry_after
        out_quotas["circuit_breaker_note"] = format_circuit_breaker_message(
            "pulsarr", breaker_retry_after, ctx.locale
        )
        out_quotas["note"] = CIRCUIT_BREAKER_MODEL_NOTE
    # The card gets full rows: `_widgets` is popped before the model sees the
    # result, so it does not cost context the way `users` above would.
    widget_keys = ("user_id", "username", "role", "pulsarr_user_id", "can_request", "pending_held", "quota")
    out_quotas["_widgets"] = [
        {
            "kind": "admin_quotas",
            "configured": configured,
            "users": [
                {k: entry.get(k) for k in widget_keys if k in entry}
                for entry in raw_users[:_max_quota_users]
            ],
        }
    ]
    if truncated:
        out_quotas["truncated"] = True
    return out_quotas


async def _find_admin_download_target(
    ctx: ToolContext,
    title: str,
    media_type: str | None,
    *,
    deferred_errors: list[IntegrationError] | None = None,
) -> dict[str, Any] | None:

    downloads_list: list[dict[str, Any]] = []
    try:
        telemetry = await admin_ops.get_downloads(ctx.user)
        downloads_list = list(telemetry.get("downloads") or [])
        if (
            not downloads_list
            and telemetry.get("available") is False
            and telemetry.get("maintenance")
            and deferred_errors is not None
        ):
            log.info(
                "_find_admin_download_target telemetry skipped: download services in maintenance mode"
            )
            deferred_errors.append(ServiceMaintenanceError("downloads"))
    except (AdminOpsError, IntegrationError) as exc:
        cause = _unwrap_integration_cause(exc)
        if isinstance(cause, TRANSIENT_SERVICE_ERRORS):
            log.info(
                "_find_admin_download_target telemetry deferred: %s",
                cause.public_message,
            )
            if deferred_errors is not None:
                deferred_errors.append(cause)
        downloads_list = []

    target_lower = title.strip().lower()
    for dl in downloads_list:
        dl_type = dl.get("media_type")
        if media_type and dl_type and dl_type != media_type:
            continue
        candidate_title = str(dl.get("title") or dl.get("name") or "")
        if candidate_title and (
            _matches_title(title, candidate_title)
            or target_lower in candidate_title.lower()
        ):
            return dl

    # Fall back to scanning Arr queues directly if telemetry missed an Arr-only queue item.
    queue_sources: list[tuple[Any, str]] = []
    if radarr.configured and media_type in {None, "movie"}:
        queue_sources.append((radarr, "movie"))
    if sonarr.configured and media_type in {None, "show"}:
        queue_sources.append((sonarr, "show"))

    for client, mtype in queue_sources:
        try:
            records = await client.get_queue()
        except TRANSIENT_SERVICE_ERRORS as exc:
            log.info(
                "_find_admin_download_target queue scan deferred for %s: %s",
                exc.service,
                exc.public_message,
            )
            if deferred_errors is not None:
                deferred_errors.append(exc)
            continue
        except IntegrationError:
            continue
        matched_recs: list[dict[str, Any]] = []
        for rec in records or []:
            if not isinstance(rec, dict):
                continue
            entity = rec.get("movie" if mtype == "movie" else "series") or {}
            rec_title = str(entity.get("title") or rec.get("title") or "")
            if rec_title and (
                _matches_title(title, rec_title) or target_lower in rec_title.lower()
            ):
                matched_recs.append(rec)
        if matched_recs:
            first = matched_recs[0]
            entity = first.get("movie" if mtype == "movie" else "series") or {}
            qids = [int(r["id"]) for r in matched_recs if r.get("id") is not None]
            ep_ids = [
                int(r.get("episodeId") or (r.get("episode") or {}).get("id"))
                for r in matched_recs
                if (r.get("episodeId") or (r.get("episode") or {}).get("id")) is not None
            ]
            item_id = (
                first.get("movieId")
                or (first.get("movie") or {}).get("id")
                or first.get("seriesId")
                or (first.get("series") or {}).get("id")
            )
            status_msgs = first.get("statusMessages") or []
            reason = first.get("errorMessage") or (
                status_msgs[0].get("title")
                if status_msgs and isinstance(status_msgs[0], dict)
                else None
            )
            return {
                "title": entity.get("title") or first.get("title") or title,
                "media_type": mtype,
                "stuck_reason": reason or first.get("trackedDownloadStatus"),
                "queue_id": qids[0] if qids else None,
                "queue_ids": qids,
                "item_id": item_id,
                "episode_ids": ep_ids or None,
                "hash": str(first.get("downloadId") or "").strip().lower() or None,
            }
    return None


async def prepare_admin_fix_stuck_download(
    ctx: ToolContext,
    title: str,
    action: str,
    media_type: str | None = None,
) -> dict:
    """Prepare a confirmation card to remediate a stuck download."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    clean_title = (title or "").strip()
    if not clean_title:
        return {"error": "A download title is required."}

    norm_action = (action or "").strip().lower()
    if norm_action not in {"blocklist_and_research", "resume_torrent", "reannounce_torrent"}:
        return {
            "error": (
                "action must be 'blocklist_and_research', 'resume_torrent', "
                "or 'reannounce_torrent'."
            )
        }

    if norm_action in {"resume_torrent", "reannounce_torrent"} and not qbittorrent.configured:
        return {"error": "qBittorrent is not configured on this server."}
    if norm_action == "blocklist_and_research" and not (radarr.configured or sonarr.configured):
        return {"error": "Radarr and Sonarr are not configured on this server."}

    deferred_errors: list[IntegrationError] = []
    target = await _find_admin_download_target(
        ctx, clean_title, media_type, deferred_errors=deferred_errors
    )
    if target is None and norm_action in {"resume_torrent", "reannounce_torrent"}:
        try:
            qbit_hit = await qbittorrent.find_download(clean_title)
        except TRANSIENT_SERVICE_ERRORS as exc:
            log.info(
                "prepare_admin_fix_stuck_download qBittorrent lookup deferred: %s",
                exc.public_message,
            )
            deferred_errors.append(exc)
            qbit_hit = None
        except IntegrationError:
            qbit_hit = None
        if qbit_hit:
            target = {
                "title": qbit_hit.get("name") or clean_title,
                "media_type": media_type,
                "stuck_reason": qbit_hit.get("stuck_reason") or qbit_hit.get("state"),
                "hash": qbit_hit.get("hash"),
            }

    if target is None:
        if norm_action in {"resume_torrent", "reannounce_torrent"}:
            required_services = {"qbittorrent", "downloads"}
        else:
            required_services = {"downloads"}
            if media_type in {None, "movie"}:
                required_services.add("radarr")
            if media_type in {None, "show"}:
                required_services.add("sonarr")
        relevant_deferred = [
            exc
            for exc in deferred_errors
            if (exc.service or "").strip().lower() in required_services
        ]
        if relevant_deferred:
            specific = [
                exc
                for exc in relevant_deferred
                if (exc.service or "").strip().lower() != "downloads"
            ]
            pool = specific or relevant_deferred
            distinct_services = {(exc.service or "").strip().lower() for exc in pool}
            if len(distinct_services) > 1:
                if all(isinstance(exc, ServiceMaintenanceError) for exc in pool):
                    return build_maintenance_tool_result("downloads", ctx.locale)
                breaker_pool = [
                    exc for exc in pool if isinstance(exc, CircuitBreakerOpenError)
                ]
                if breaker_pool:
                    max_retry = max(exc.retry_after for exc in breaker_pool)
                    return build_circuit_breaker_tool_result("downloads", max_retry, ctx.locale)
            return build_integration_tool_error(pool[0], ctx.locale)
        return {"error": f"No active or stuck download matching '{clean_title}' was found."}

    resolved_type = target.get("media_type") or media_type
    torrent_hash = str(target.get("hash") or "").strip().lower() or None
    queue_id = target.get("queue_id")
    if norm_action in {"resume_torrent", "reannounce_torrent"} and not torrent_hash:
        return {"error": f"Found '{target.get('title') or clean_title}', but it has no qBittorrent hash."}
    if norm_action == "blocklist_and_research":
        if queue_id is None:
            return {
                "error": (
                    f"Found '{target.get('title') or clean_title}', but no Radarr/Sonarr queue id "
                    "was matched — try resume_torrent instead if it is in qBittorrent."
                )
            }
        if resolved_type not in {"movie", "show"}:
            return {"error": "Could not determine whether this download belongs to Radarr or Sonarr."}

    el = ctx.locale == "el"
    if norm_action == "blocklist_and_research":
        confirm_label = "Μπλοκάρισμα & νέα αναζήτηση" if el else "Blocklist & re-search"
    elif norm_action == "reannounce_torrent":
        confirm_label = "Επανασύνδεση tracker" if el else "Reannounce torrent"
    else:
        confirm_label = "Συνέχιση torrent" if el else "Resume torrent"

    dl_title = str(target.get("title") or target.get("name") or clean_title)
    return {
        "confirmation": {
            "kind": "admin_fix_stuck_download",
            "title": dl_title,
            "action": norm_action,
            "media_type": resolved_type,
            "reason": target.get("stuck_reason") or target.get("diagnosis"),
            "queue_id": queue_id,
            "queue_ids": target.get("queue_ids"),
            "item_id": target.get("item_id"),
            "episode_ids": target.get("episode_ids"),
            "torrent_hash": torrent_hash,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT claim the download has been remediated yet.",
        ),
    }


def _format_qbit_action_receipt(action: str, title: str, *, el: bool) -> str:
    norm = str(action or "").strip().lower()
    if norm == "resume_torrent":
        return (
            f"✓ Στάλθηκε εντολή συνέχισης στο qBittorrent για το «{title}»."
            if el
            else f"✓ Resumed torrent in qBittorrent for {title}."
        )
    if norm == "reannounce_torrent":
        return (
            f"✓ Στάλθηκε εντολή επανασύνδεσης tracker στο qBittorrent για το «{title}»."
            if el
            else f"✓ Reannounced torrent to trackers in qBittorrent for {title}."
        )
    return (
        f"✓ Στάλθηκε εντολή στο qBittorrent για το «{title}»."
        if el
        else f"✓ Sent command to qBittorrent for {title}."
    )


async def execute_admin_fix_stuck_download(
    ctx: ToolContext,
    payload: dict,
) -> dict:
    """Execute a confirmed stuck-download remediation."""
    if ctx.user.role != Role.ADMIN:
        return _admin_denied_execute(ctx.locale)

    el = ctx.locale == "el"
    action = str(payload.get("action") or "").strip().lower()
    title = str(payload.get("title") or "?")

    if action in {"resume_torrent", "reannounce_torrent"}:
        torrent_hash = str(payload.get("torrent_hash") or "").strip().lower()
        if not torrent_hash:
            return _admin_exec_error(ctx.locale, "torrent_target_required")
        try:
            res = await admin_ops.remediate_download(
                action=action,
                torrent_hash=torrent_hash,
                allow_queue_lookup=False,
            )
        except AdminOpsError as exc:
            return _admin_ops_exec_error(ctx.locale, exc)
        return {
            "ok": True,
            "action": res["action"],
            "hash": res["hash"],
            "message": _format_qbit_action_receipt(res.get("action") or action, title, el=el),
        }

    # blocklist_and_research
    try:
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            queue_id=payload.get("queue_id"),
            queue_ids=payload.get("queue_ids"),
            media_type=payload.get("media_type"),
            item_id=payload.get("item_id"),
            episode_ids=payload.get("episode_ids") or None,
            allow_queue_lookup=False,
        )
    except AdminOpsError as exc:
        return _admin_ops_exec_error(ctx.locale, exc)

    searched = res["result"].get("searched")
    if searched is False:
        message = (
            f"⚠ Μπλοκαρίστηκε η προβληματική λήψη για το «{title}», αλλά δεν ξεκίνησε νέα αναζήτηση. Κάνε χειροκίνητη αναζήτηση αν χρειάζεται."
            if el
            else f"⚠ Blocklisted the stuck release for {title}, but a fresh search could not start. Trigger a manual search if needed."
        )
    else:
        message = (
            f"✓ Μπλοκαρίστηκε η προβληματική λήψη και ξεκίνησε νέα αναζήτηση για το «{title}»."
            if el
            else f"✓ Blocklisted the stuck release and triggered a fresh search for {title}."
        )

    return {
        "ok": True,
        "action": "blocklist_and_research",
        "service": res["service"],
        "result": res["result"],
        "message": message,
    }


async def admin_get_escalations(
    ctx: ToolContext,
    status: str | None = None,
) -> dict:
    """List user-submitted escalations joined with reporting users."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    _max_escalations = 15
    stmt = (
        select(Escalation, User)
        .outerjoin(User, col(Escalation.user_id) == col(User.id))
        .order_by(desc(col(Escalation.created_at)))
        .limit(_max_escalations + 1)
    )
    if status:
        clean_status = status.strip().lower()
        valid_statuses = {s.value for s in EscalationStatus}
        if clean_status not in valid_statuses:
            return {"error": f"Invalid escalation status '{status}'. Use open, acknowledged, or resolved."}
        stmt = stmt.where(col(Escalation.status) == clean_status)

    with ctx.db_session() as s:
        rows = list(s.exec(stmt).all())
    truncated = len(rows) > _max_escalations
    rows = rows[:_max_escalations]
    compact_items: list[dict[str, Any]] = []
    widget_items: list[dict[str, Any]] = []
    for esc, user in rows:
        username = user.username if user else f"user#{esc.user_id}"
        esc_status = str(getattr(esc.status, "value", esc.status))
        created_at = ensure_utc(esc.created_at).isoformat(timespec="seconds")
        replied_at = (
            ensure_utc(esc.replied_at).isoformat(timespec="seconds")
            if esc.replied_at
            else None
        )

        compact_item: dict[str, Any] = {
            "id": esc.id,
            "user": username,
            "summary": _truncate_text(esc.summary, 90) or "",
            "status": esc_status,
            "created_at": created_at,
        }
        if reply := _truncate_text(esc.admin_reply, 60):
            compact_item["admin_reply"] = reply
        if replied_at:
            compact_item["replied_at"] = replied_at
        compact_items.append(compact_item)

        widget_item: dict[str, Any] = {
            "id": esc.id,
            "user": username,
            "summary": esc.summary or "",
            "status": esc_status,
            "created_at": created_at,
        }
        if esc.admin_reply and str(esc.admin_reply).strip():
            widget_item["admin_reply"] = esc.admin_reply
        if replied_at:
            widget_item["replied_at"] = replied_at
        widget_items.append(widget_item)

    out_esc: dict[str, Any] = {
        "count": len(compact_items),
        "escalations": compact_items,
        "_widgets": [
            {
                "kind": "admin_escalations",
                "status_filter": status.strip().lower() if status else None,
                "items": widget_items,
            }
        ],
    }
    if truncated:
        out_esc["truncated"] = True
    return out_esc


async def prepare_admin_reply_escalation(
    ctx: ToolContext,
    escalation_id: int,
    status: str,
    reply: str,
) -> dict:
    """Prepare a confirmation card to update status and reply on a user escalation."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    with ctx.db_session() as s:
        escalation = s.get(Escalation, int(escalation_id))
        if escalation is None:
            return {"error": f"Escalation #{escalation_id} was not found."}

        norm_status = str(status or "").strip().lower()
        if norm_status not in {s_val.value for s_val in EscalationStatus}:
            return {"error": "status must be 'open', 'acknowledged', or 'resolved'."}

        clean_reply = (reply or "").strip()
        if not clean_reply:
            return {"error": "Reply text cannot be empty."}

        reporter = s.get(User, escalation.user_id)
    reporter_name = reporter.username if reporter else f"user#{escalation.user_id}"

    el = ctx.locale == "el"
    confirm_label = "Αποστολή απάντησης" if el else "Send reply"
    return {
        "confirmation": {
            "kind": "admin_reply_escalation",
            "escalation_id": escalation.id,
            "user": reporter_name,
            "summary": escalation.summary,
            "status": norm_status,
            "reply": clean_reply,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT claim the escalation reply has been sent yet.",
        ),
    }


_ESCALATION_STATUS_LABELS: dict[str, tuple[str, str]] = {
    "open": ("Open", "Ανοιχτή"),
    "acknowledged": ("Acknowledged", "Σε εξέλιξη"),
    "resolved": ("Resolved", "Επιλύθηκε"),
}


def _localize_escalation_status(status: Any, *, el: bool) -> str:
    raw = str(getattr(status, "value", status) or "").strip()
    labels = _ESCALATION_STATUS_LABELS.get(raw.lower())
    if labels is None:
        return raw
    return labels[1] if el else labels[0]


async def execute_admin_reply_escalation(
    ctx: ToolContext,
    payload: dict,
) -> dict:
    """Save a confirmed escalation reply/status and push-notify the user."""
    if ctx.user.role != Role.ADMIN:
        return _admin_denied_execute(ctx.locale)

    el = ctx.locale == "el"
    esc_id = payload.get("escalation_id")
    if esc_id is None:
        return _admin_exec_error(ctx.locale, "escalation_id_required")

    try:
        res = await admin_ops.reply_to_escalation(
            ctx.session,
            int(esc_id),
            status=str(payload.get("status") or ""),
            reply=str(payload.get("reply") or ""),
        )
    except AdminOpsError as exc:
        return _admin_ops_exec_error(ctx.locale, exc)

    status_val = res["status"]
    status_label = _localize_escalation_status(status_val, el=el)
    return {
        "ok": True,
        "escalation_id": res["escalation_id"],
        "status": status_val,
        "message": (
            f"✓ Η αναφορά #{res['escalation_id']} ενημερώθηκε ({status_label}) και ειδοποιήθηκε ο χρήστης."
            if el
            else f"✓ Escalation #{res['escalation_id']} updated ({status_label}) and user notified."
        ),
    }


async def prepare_admin_invite_plex_user(
    ctx: ToolContext,
    identifier: str,
    email: str | None = None,
    send_plex_invite: bool = True,
    send_welcome_email: bool = True,
    locale: str | None = None,
) -> dict:
    """Prepare a confirmation card to invite a Plex user and/or send welcome email."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}

    from app.integrations import onboarding

    ident = (identifier or "").strip()
    explicit_email = (email or "").strip() or None
    if send_plex_invite and not ident:
        return {"error": "Plex username or email is required to send a Plex invite."}
    if not send_plex_invite and not send_welcome_email:
        return {"error": "Enable at least one action (send_plex_invite or send_welcome_email)."}

    resolved_email = explicit_email or (ident if "@" in ident else None)
    if not send_plex_invite and send_welcome_email and (not resolved_email or "@" not in resolved_email):
        return {"error": "A valid email address is required to send the welcome email."}

    library_names: list[str] = []
    library_ids: list[int] | None = None
    if send_plex_invite:
        try:
            libs = await onboarding.get_plex_libraries()
            selected = [lib for lib in libs if lib.get("default_selected")] or libs
            library_names = [str(lib["title"]) for lib in selected if lib.get("title")]
            ids = [int(lib["id"]) for lib in selected if lib.get("id") is not None]
            library_ids = ids or None
        except Exception as exc:  # noqa: BLE001
            log.debug("Could not fetch Plex libraries for invite preview: %s", exc)

    norm_locale: str | None = None
    if locale is not None:
        clean_loc = str(locale).strip().lower()
        if clean_loc in {"el", "en"}:
            norm_locale = clean_loc

    el = ctx.locale == "el"
    confirm_label = "Αποστολή πρόσκλησης" if el else "Send invite"
    return {
        "confirmation": {
            "kind": "admin_invite_plex_user",
            "identifier": ident,
            "email": resolved_email,
            "send_plex_invite": bool(send_plex_invite),
            "send_welcome_email": bool(send_welcome_email),
            "libraries": library_names,
            "library_section_ids": library_ids,
            "locale": norm_locale,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT claim the Plex invite or welcome email has been sent yet.",
        ),
    }


async def execute_admin_invite_plex_user(
    ctx: ToolContext,
    payload: dict,
) -> dict:
    """Execute a confirmed Plex user share invite and/or welcome email."""
    if ctx.user.role != Role.ADMIN:
        return _admin_denied_execute(ctx.locale)

    el = ctx.locale == "el"
    identifier = str(payload.get("identifier") or "").strip()
    explicit_email = str(payload.get("email") or "").strip() or None
    do_plex = bool(payload.get("send_plex_invite", True))
    do_email = bool(payload.get("send_welcome_email", True))
    email_locale = str(payload.get("locale") or "").strip().lower() or None

    try:
        res = await admin_ops.invite_plex_user_and_welcome(
            identifier=identifier,
            email=explicit_email,
            library_section_ids=payload.get("library_section_ids"),
            send_plex_invite=do_plex,
            send_welcome_email=do_email,
            locale=email_locale,
        )
    except AdminOpsError as exc:
        return _admin_ops_exec_error(ctx.locale, exc)

    plex_invited = res["plex_invited"]
    email_sent = res["email_sent"]
    resolved_email = res["resolved_email"]
    email_note_code = res["email_reason"]

    parts_en: list[str] = []
    parts_el: list[str] = []
    if plex_invited:
        parts_en.append(f"Plex invite sent to {identifier}")
        parts_el.append(f"στάλθηκε πρόσκληση Plex στον/στην {identifier}")
    if email_sent:
        parts_en.append(f"welcome email sent to {resolved_email}")
        parts_el.append(f"στάλθηκε email καλωσορίσματος στο {resolved_email}")
    elif do_email and email_note_code:
        note_en = "missing email" if email_note_code == "missing_email" else "send failed"
        note_el = "λείπει email" if email_note_code == "missing_email" else "αποτυχία αποστολής"
        parts_en.append(f"welcome email skipped ({note_en})")
        parts_el.append(f"το email καλωσορίσματος παραλείφθηκε ({note_el})")

    return {
        "ok": True,
        "plex_invited": plex_invited,
        "plex_status": res["plex_status"],
        "resolved_email": resolved_email,
        "email_sent": email_sent,
        "message": (
            "✓ Έγινε: " + ", ".join(parts_el) + "."
            if el
            else "✓ Done: " + ", ".join(parts_en) + "."
        ),
    }


async def prepare_admin_revert_subtitle_timing(
    ctx: ToolContext,
    audit_id: int,
) -> dict:
    """Prepare a confirmation card to negate an audited subtitle timing shift."""
    if ctx.user.role != Role.ADMIN:
        return {"error": "Admin access required."}
    with ctx.db_session() as s:
        try:
            validated = admin_ops.validate_subtitle_timing_revert(s, int(audit_id))
        except AdminOpsError as exc:
            if exc.code == "omnisub_unconfigured":
                return _SUBTITLES_OFF
            return {"error": exc.message}

        audit = validated["audit"]
        data = validated["data"]
        item = validated["item"]
        author = s.get(User, audit.user_id)
    author_name = (
        author.username if author else data.get("username") or f"user#{audit.user_id}"
    )

    el = ctx.locale == "el"
    confirm_label = "Επαναφορά χρονισμού" if el else "Revert timing"
    return {
        "confirmation": {
            "kind": "admin_revert_subtitle_timing",
            "audit_id": audit.id,
            "title": item["title"],
            "media_type": item["media_type"],
            "season": validated["season"],
            "episode": validated["episode"],
            "offset_ms": validated["orig_offset"],
            "user": author_name,
            "item": item,
        },
        "confirm_button_label": confirm_label,
        "note": _confirm_note(
            confirm_label,
            "Do NOT claim the subtitle timing has been reverted yet.",
        ),
    }


async def execute_admin_revert_subtitle_timing(
    ctx: ToolContext,
    payload: dict,
) -> dict:
    """Negate a recorded subtitle timing shift and mark the audit record reverted."""
    if ctx.user.role != Role.ADMIN:
        return _admin_denied_execute(ctx.locale)
    if not omnisub.configured:
        return _admin_exec_error(ctx.locale, "omnisub_not_configured")

    el = ctx.locale == "el"
    audit_id = payload.get("audit_id")
    if audit_id is None:
        return _admin_exec_error(ctx.locale, "mutation_id_required")

    raw_item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
    override_item: dict[str, Any] = {}
    if raw_item.get("media_type") or payload.get("media_type"):
        override_item["media_type"] = raw_item.get("media_type") or payload.get("media_type")
    if raw_item.get("title") or payload.get("title"):
        override_item["title"] = raw_item.get("title") or payload.get("title")
    for key in ("year", "tmdb_id", "tvdb_id"):
        if raw_item.get(key) is not None:
            override_item[key] = raw_item.get(key)

    override_offset = (
        int(payload["offset_ms"]) if payload.get("offset_ms") is not None else None
    )

    try:
        res = await admin_ops.revert_subtitle_timing(
            ctx.session,
            ctx.user,
            int(audit_id),
            override_orig_offset=override_offset,
            override_item=override_item or None,
            override_season=payload.get("season"),
            override_episode=payload.get("episode"),
        )
    except AdminOpsError as exc:
        mapped = build_integration_exec_error(exc, ctx.locale, error_code=exc.error_code)
        if mapped is not None:
            return mapped
        if exc.code and exc.code != "omnisub_unconfigured":
            return confirm_error(
                subtitles.error_message(exc.code, ctx.locale, exc.extra),
                retryable=is_admin_ops_error_retryable(exc),
            )
        return _admin_ops_exec_error(ctx.locale, exc)

    revert_offset = res["offset_ms"]
    item_title = res["item"]["title"]
    span = subtitles.format_offset(revert_offset, ctx.locale)
    return {
        "ok": True,
        "audit_id": res["audit_id"],
        "offset_ms": revert_offset,
        "result": res["result"],
        "message": (
            f"✓ Επαναφέρθηκε ο χρονισμός υποτίτλων του «{item_title}» ({span})."
            if el
            else f"✓ Reverted subtitle timing for {item_title} ({span})."
        ),
    }


# --------------------------------------------------------------------------
# Dispatch
# --------------------------------------------------------------------------

READ_HANDLERS = {
    "get_my_playback": get_my_playback,
    "get_my_playback_history": get_my_playback_history,
    "get_server_load": get_server_load,
    "check_media": check_media,
    "get_media_tracks": get_media_tracks,
    "get_whats_new_and_upcoming": get_whats_new_and_upcoming,
    "get_download_status": get_download_status,
    "get_my_requests": get_my_requests,
    "get_playback_logs": get_playback_logs,
    "search_guides": search_guides,
    "check_subtitles": check_subtitles,
    "admin_get_live_sessions": admin_get_live_sessions,
    "admin_get_server_health": admin_get_server_health,
    "admin_get_pulsarr_approvals": admin_get_pulsarr_approvals,
    "admin_get_all_quotas": admin_get_all_quotas,
    "admin_get_escalations": admin_get_escalations,
}

PREPARE_HANDLERS = {
    "request_media": prepare_request_media,
    "download_media": prepare_download_media,
    "remove_from_watchlist": prepare_remove_from_watchlist,
    "rescue_leaving_soon": prepare_rescue_leaving_soon,
    "contact_owner": prepare_contact_owner,
    "request_subtitles": prepare_request_subtitles,
    "fix_subtitle_timing": prepare_fix_subtitle_timing,
    "admin_review_pulsarr_approval": prepare_admin_review_pulsarr_approval,
    "admin_fix_stuck_download": prepare_admin_fix_stuck_download,
    "admin_reply_escalation": prepare_admin_reply_escalation,
    "admin_invite_plex_user": prepare_admin_invite_plex_user,
    "admin_revert_subtitle_timing": prepare_admin_revert_subtitle_timing,
}

EXECUTE_HANDLERS = {
    "request_media": execute_request_media,
    "download_media": execute_download_media,
    "remove_from_watchlist": execute_remove_from_watchlist,
    "rescue_leaving_soon": execute_rescue_leaving_soon,
    "contact_owner": execute_contact_owner,
    "request_subtitles": execute_request_subtitles,
    "fix_subtitle_timing": execute_fix_subtitle_timing,
    "admin_review_pulsarr_approval": execute_admin_review_pulsarr_approval,
    "admin_fix_stuck_download": execute_admin_fix_stuck_download,
    "admin_reply_escalation": execute_admin_reply_escalation,
    "admin_invite_plex_user": execute_admin_invite_plex_user,
    "admin_revert_subtitle_timing": execute_admin_revert_subtitle_timing,
}
