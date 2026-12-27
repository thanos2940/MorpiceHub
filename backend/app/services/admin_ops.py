"""Transport-agnostic Owner Ops domain service.

Owns business logic shared between `app.routers.admin` (REST API) and
`app.agent.handlers` (AI Concierge tools). Free of FastAPI and agent
presentation dependencies.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any, Literal

from sqlmodel import Session, col, func, select

from app import push, subtitles
from app.async_utils import empty_dict
from app.db import engine, run_db, run_with_session
from app.integrations import downloads as downloads_mod
from app.integrations import onboarding
from app.integrations.arr import ARR_BLOCKLIST_DEADLINE_SECONDS, radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    ensure_maintenance_state_loaded,
    is_service_in_maintenance,
    log_integration_failure,
    sanitize_error_message,
    scoped_request_deadline,
)
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import (
    Escalation,
    EscalationStatus,
    SharedMutationAudit,
    User,
    ensure_utc,
    utcnow,
)
from app.redaction import redact_secrets
from app.resilience import run_bounded_batch
from app.routers import status as status_router
from app.routers.requests import _matches_title

log = logging.getLogger(__name__)

ErrorCategory = Literal[
    "bad_request",
    "not_found",
    "unprocessable",
    "unavailable",
    "upstream",
]


class AdminOpsError(Exception):
    """Domain error raised by Owner Ops service operations."""

    def __init__(
        self,
        category: ErrorCategory,
        message: str,
        *,
        public_message: str | None = None,
        code: str | None = None,
        error_code: str | None = None,
        error_params: dict[str, str] | None = None,
        extra: dict[str, Any] | None = None,
        cause: Exception | None = None,
    ) -> None:
        super().__init__(message)
        self.category = category
        self.message = message
        self.public_message = public_message or message
        self.code = code
        # Stable client-facing code, localized by the frontend via admin.errors.*.
        self.error_code = error_code
        self.error_params = error_params or {}
        self.extra = extra or {}
        self.cause = cause


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


# ---------------------------------------------------------------------------
# 1. Server health aggregation
# ---------------------------------------------------------------------------


def _extract_pending_approval_count(stats: Any) -> int | None:
    """Extract a numeric pending-approval count from Pulsarr /v1/approval/stats."""
    if not isinstance(stats, dict):
        return None
    candidates: list[dict[str, Any]] = [stats]
    for nested_key in ("stats", "data", "counts", "summary"):
        nested = stats.get(nested_key)
        if isinstance(nested, dict):
            candidates.append(nested)
    for mapping in candidates:
        for key in ("pending", "pendingCount", "pending_count", "totalPending", "total_pending"):
            val = mapping.get(key)
            if isinstance(val, bool) or val is None:
                continue
            if isinstance(val, int) and val >= 0:
                return val
            if isinstance(val, float) and val.is_integer() and val >= 0:
                return int(val)
            if isinstance(val, str):
                text = val.strip()
                if text.isdigit():
                    return int(text)
    return None


async def _fetch_pending_approvals_count() -> int:
    """Fetch pending approval count via /v1/approval/stats with full-list fallback."""
    stats = await pulsarr.get_approval_stats()
    count = _extract_pending_approval_count(stats)
    if count is not None:
        return count
    pending = await pulsarr.get_all_pending_approvals()
    return len(pending) if isinstance(pending, list) else 0


async def _zero() -> int:
    return 0


def _count_open_escalations(session: Session) -> int:
    return int(
        session.exec(
            select(func.count())
            .select_from(Escalation)
            .where(Escalation.status == EscalationStatus.OPEN)
        ).one()
    )


def _count_escalations(session: Session) -> tuple[int, int]:
    open_count = _count_open_escalations(session)
    unresolved_count = int(
        session.exec(
            select(func.count())
            .select_from(Escalation)
            .where(Escalation.status != EscalationStatus.RESOLVED)
        ).one()
    )
    return open_count, unresolved_count


async def get_attention_counts(session: Session | None) -> dict[str, Any]:
    """Return lightweight admin badge counts: open escalations and pending approvals.

    With ``session`` None, opens a short-lived SQLite session for the indexed
    ``COUNT`` query (and maintenance-state preload) and closes it before
    awaiting Pulsarr I/O.
    """
    def _load_counts(db: Session) -> int:
        open_count = _count_open_escalations(db)
        ensure_maintenance_state_loaded(session=db)
        return open_count

    open_escalations = await run_with_session(
        session,
        _load_counts,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )

    pending_approvals = 0
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    if pulsarr.configured:
        if is_service_in_maintenance("pulsarr"):
            log.debug("Admin attention counts skipped Pulsarr approvals (maintenance mode)")
            maintenance.append("pulsarr")
        else:
            try:
                count = await _fetch_pending_approvals_count()
                pending_approvals = (
                    count if isinstance(count, int) and not isinstance(count, bool) else 0
                )
            except ServiceMaintenanceError:
                log.debug("Admin attention counts skipped Pulsarr approvals (maintenance mode)")
                maintenance.append("pulsarr")
            except Exception as exc:
                sanitized = log_integration_failure(
                    log,
                    "Admin attention counts failed to load Pulsarr approvals",
                    exc,
                    service="pulsarr",
                )
                degraded["pulsarr"] = sanitized

    payload: dict[str, Any] = {
        "open_escalations": open_escalations,
        "pending_approvals": pending_approvals,
    }
    if degraded:
        payload["degraded"] = degraded
    if maintenance:
        payload["maintenance"] = maintenance
    return payload


def _collect_activity_counts_and_degraded(
    *,
    approvals_res: Any,
    downloads_res: Any,
    activity_res: Any,
    include_activity: bool,
    log_prefix: str,
) -> tuple[int, int, int, int, dict[str, str]]:
    """Normalize approvals, stuck downloads, and stream activity results plus degraded map."""
    degraded: dict[str, str] = {}

    if isinstance(approvals_res, ServiceMaintenanceError):
        log.debug("%s skipped Pulsarr approvals (maintenance mode)", log_prefix)
    elif isinstance(approvals_res, Exception):
        sanitized = log_integration_failure(
            log,
            f"{log_prefix} failed to load Pulsarr approvals",
            approvals_res,
        )
        degraded["pulsarr"] = sanitized

    if isinstance(downloads_res, ServiceMaintenanceError):
        log.debug("%s skipped downloads (maintenance mode)", log_prefix)
    elif isinstance(downloads_res, Exception):
        source = (
            downloads_res.service
            if isinstance(downloads_res, IntegrationError) and downloads_res.service
            else "downloads"
        )
        sanitized = log_integration_failure(
            log,
            f"{log_prefix} failed to load downloads",
            downloads_res,
            service=source,
        )
        degraded[source] = sanitized
    elif isinstance(downloads_res, dict):
        if isinstance(downloads_res.get("degraded"), dict):
            for src, err_msg in downloads_res["degraded"].items():
                degraded.setdefault(str(src), sanitize_error_message(err_msg))
        elif (
            downloads_res.get("available") is False
            and not downloads_res.get("maintenance")
            and (qbittorrent.configured or radarr.configured or sonarr.configured)
        ):
            degraded.setdefault(
                "downloads",
                sanitize_error_message(
                    downloads_res.get("reason") or "Download telemetry unavailable"
                ),
            )

    if isinstance(activity_res, ServiceMaintenanceError):
        log.debug("%s skipped Tautulli activity (maintenance mode)", log_prefix)
    elif include_activity and isinstance(activity_res, Exception):
        sanitized = log_integration_failure(
            log,
            f"{log_prefix} failed to load Tautulli activity",
            activity_res,
        )
        degraded["tautulli"] = sanitized

    pending_approvals = (
        approvals_res
        if isinstance(approvals_res, int) and not isinstance(approvals_res, bool)
        else 0
    )
    stuck_downloads = (
        int(downloads_res.get("stuck_count") or 0)
        if isinstance(downloads_res, dict)
        else 0
    )
    needs_owner_downloads = (
        int(downloads_res.get("needs_owner_count") or 0)
        if isinstance(downloads_res, dict)
        else 0
    )
    sessions_list = (
        (activity_res.get("sessions") or [])
        if isinstance(activity_res, dict)
        else []
    )
    return (
        pending_approvals,
        stuck_downloads,
        needs_owner_downloads,
        len(sessions_list),
        degraded,
    )


async def get_admin_summary(session: Session | None) -> dict[str, Any]:
    """Return lightweight Admin shell counts, degraded keys, and local maintenance flags.

    Skips integration health probes, Arr health checks, disk metrics, and the
    ``unresolved_escalations`` SQL count. With ``session`` None, opens a
    short-lived SQLite session and closes it before awaiting upstream I/O.
    """
    def _load_summary_counts(db: Session) -> int:
        open_count = _count_open_escalations(db)
        ensure_maintenance_state_loaded(session=db)
        return open_count

    open_escalations = await run_with_session(
        session,
        _load_summary_counts,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )

    maintenance: dict[str, bool] = {
        name: is_service_in_maintenance(name)
        for name in status_router.INTEGRATION_CLIENTS
    }

    downloads_active = (
        (qbittorrent.configured and not maintenance.get("qbittorrent", False))
        or (radarr.configured and not maintenance.get("radarr", False))
        or (sonarr.configured and not maintenance.get("sonarr", False))
    )

    approvals_res, downloads_res, activity_res = await asyncio.gather(
        _fetch_pending_approvals_count()
        if (pulsarr.configured and not maintenance.get("pulsarr", False))
        else _zero(),
        downloads_mod.get_admin_stuck_downloads_summary() if downloads_active else empty_dict(),
        tautulli.get_activity()
        if (tautulli.configured and not maintenance.get("tautulli", False))
        else empty_dict(),
        return_exceptions=True,
    )

    (
        pending_approvals,
        stuck_downloads,
        _needs_owner_downloads,
        active_streams,
        degraded,
    ) = _collect_activity_counts_and_degraded(
        approvals_res=approvals_res,
        downloads_res=downloads_res,
        activity_res=activity_res,
        include_activity=True,
        log_prefix="Admin summary",
    )

    return {
        "open_escalations": open_escalations,
        "pending_approvals": pending_approvals,
        "stuck_downloads": stuck_downloads,
        "active_streams": active_streams,
        "degraded": degraded,
        "maintenance": maintenance,
    }


async def get_server_health(
    session: Session | None,
    *,
    include_activity: bool = False,
    probe_integrations_fn: Callable[[], Awaitable[dict[str, Any]]] | None = None,
    arr_health_fn: Callable[[], Awaitable[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Aggregate escalations, approvals, downloads, optional streams, health, and disks.

    Counts only: escalations via SQL COUNT, approvals via Pulsarr's stats
    endpoint, stuck downloads via the lightweight counter. With ``session``
    None, a short-lived session is used so none is held across upstream calls.
    """
    open_escalations, unresolved_escalations = await run_with_session(
        session,
        _count_escalations,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )

    probe_fn = probe_integrations_fn or status_router._probe_integrations
    arr_fn = arr_health_fn or status_router.get_arr_health_summary

    downloads_active = (
        (qbittorrent.configured and not is_service_in_maintenance("qbittorrent"))
        or (radarr.configured and not is_service_in_maintenance("radarr"))
        or (sonarr.configured and not is_service_in_maintenance("sonarr"))
    )

    approvals_res, downloads_res, activity_res, services_res, arr_health_res = await asyncio.gather(
        _fetch_pending_approvals_count()
        if (pulsarr.configured and not is_service_in_maintenance("pulsarr"))
        else _zero(),
        downloads_mod.get_admin_stuck_downloads_summary() if downloads_active else empty_dict(),
        tautulli.get_activity()
        if (
            include_activity
            and tautulli.configured
            and not is_service_in_maintenance("tautulli")
        )
        else empty_dict(),
        probe_fn(),
        arr_fn(),
        return_exceptions=True,
    )

    (
        pending_approvals,
        stuck_downloads,
        needs_owner_downloads,
        active_streams,
        degraded,
    ) = _collect_activity_counts_and_degraded(
        approvals_res=approvals_res,
        downloads_res=downloads_res,
        activity_res=activity_res,
        include_activity=include_activity,
        log_prefix="Admin overview",
    )

    if isinstance(services_res, ServiceMaintenanceError):
        log.debug("Admin overview skipped integration probe (maintenance mode)")
    elif isinstance(services_res, Exception):
        sanitized = log_integration_failure(
            log,
            "Admin overview failed to probe integrations",
            services_res,
        )
        degraded["integrations"] = sanitized

    if isinstance(arr_health_res, ServiceMaintenanceError):
        log.debug("Admin overview skipped Arr health (maintenance mode)")
    elif isinstance(arr_health_res, Exception):
        sanitized = log_integration_failure(
            log,
            "Admin overview failed to load Arr health",
            arr_health_res,
        )
        degraded["arr_health"] = sanitized
    elif isinstance(arr_health_res, dict) and isinstance(arr_health_res.get("degraded"), dict):
        for src, err_msg in arr_health_res["degraded"].items():
            degraded.setdefault(str(src), sanitize_error_message(err_msg))

    services = services_res if isinstance(services_res, dict) else {}
    arr_health = (
        arr_health_res
        if isinstance(arr_health_res, dict)
        else {
            "radarr": [],
            "sonarr": [],
            "degraded": {},
            "status": {"radarr": "error", "sonarr": "error"},
        }
    )
    disks = await asyncio.to_thread(status_router.get_disk_metrics)

    return {
        "open_escalations": open_escalations,
        "unresolved_escalations": unresolved_escalations,
        "pending_approvals": pending_approvals,
        "stuck_downloads": stuck_downloads,
        "needs_owner_downloads": needs_owner_downloads,
        "active_streams": active_streams,
        "services": services,
        "disks": disks,
        "arr_health": arr_health,
        "degraded": degraded,
    }


# ---------------------------------------------------------------------------
# 2. Live Tautulli sessions
# ---------------------------------------------------------------------------


async def get_live_sessions() -> dict[str, Any]:
    """Fetch and normalize all live Tautulli sessions with user identity."""
    if not tautulli.configured:
        return {"available": False, "sessions": [], "server_load": None}

    if is_service_in_maintenance("tautulli"):
        return {
            "available": False,
            "maintenance": True,
            "sessions": [],
            "server_load": None,
        }

    try:
        snapshot = await tautulli.get_activity_snapshot(
            include_sessions=True,
            include_identity=True,
        )
    except ServiceMaintenanceError:
        return {
            "available": False,
            "maintenance": True,
            "sessions": [],
            "server_load": None,
        }
    except IntegrationError as exc:
        raise AdminOpsError(
            "upstream",
            str(exc),
            public_message=exc.public_message,
            cause=exc,
            error_code="sessions_load_failed",
        ) from exc

    return {
        "available": True,
        "sessions": snapshot["sessions"],
        "server_load": snapshot["server_load"],
    }


# ---------------------------------------------------------------------------
# 3. Pulsarr approvals
# ---------------------------------------------------------------------------


async def _run_pulsarr_read(
    operation: Callable[[], Awaitable[dict[str, Any]]],
    maintenance_payload: Callable[[], dict[str, Any]],
) -> dict[str, Any]:
    """Run a Pulsarr-backed read operation with unified maintenance handling.

    Short-circuits before calling Pulsarr when maintenance is active and
    converts any mid-flight ``ServiceMaintenanceError`` into the same
    structured maintenance response without emitting warning logs.
    """
    if is_service_in_maintenance("pulsarr"):
        return maintenance_payload()
    try:
        return await operation()
    except ServiceMaintenanceError:
        return maintenance_payload()


async def get_pulsarr_approvals(
    *,
    status: str | None = None,
    include_stats: bool = False,
) -> dict[str, Any]:
    """Fetch Pulsarr approval requests (optionally filtered by status) and optional stats."""
    if not pulsarr.configured:
        return {"configured": False, "approvals": [], "stats": {}}

    def _maintenance_response() -> dict[str, Any]:
        return {
            "configured": True,
            "maintenance": True,
            "approvals": [],
            "stats": {},
        }

    async def _load() -> dict[str, Any]:
        approvals_coro = (
            pulsarr.get_approval_requests(status=status)
            if status
            else pulsarr.get_all_pending_approvals()
        )
        if include_stats:
            approvals_res, stats_res = await asyncio.gather(
                approvals_coro,
                pulsarr.get_approval_stats(),
                return_exceptions=True,
            )
        else:
            stats_res = {}
            try:
                approvals_res = await approvals_coro
            except Exception as exc:  # noqa: BLE001
                approvals_res = exc

        if isinstance(approvals_res, ServiceMaintenanceError):
            raise approvals_res
        if isinstance(stats_res, ServiceMaintenanceError):
            raise stats_res
        if isinstance(approvals_res, IntegrationError):
            raise AdminOpsError(
                "upstream",
                str(approvals_res),
                public_message=approvals_res.public_message,
                cause=approvals_res,
                error_code="approvals_load_failed",
            ) from approvals_res
        if isinstance(approvals_res, Exception):
            raise AdminOpsError(
                "upstream",
                redact_secrets(str(approvals_res)),
                public_message="[pulsarr] request failed",
                cause=approvals_res,
                error_code="approvals_load_failed",
            ) from approvals_res

        degraded: dict[str, str] = {}
        if isinstance(stats_res, Exception):
            sanitized = log_integration_failure(
                log,
                "Admin approvals failed to load Pulsarr stats",
                stats_res,
                service="pulsarr",
            )
            degraded["pulsarr"] = sanitized

        stats = stats_res if isinstance(stats_res, dict) else {}
        payload: dict[str, Any] = {
            "configured": True,
            "approvals": approvals_res or [],
            "stats": stats,
        }
        if degraded:
            payload["degraded"] = degraded
        return payload

    return await _run_pulsarr_read(_load, _maintenance_response)


async def review_pulsarr_approval(
    request_id: str,
    decision: Literal["approve", "reject"],
    *,
    notes: str | None = None,
) -> dict[str, Any]:
    """Approve or reject a held Pulsarr request."""
    if not pulsarr.configured:
        raise AdminOpsError(
            "bad_request",
            "Pulsarr is not configured",
            error_code="pulsarr_not_configured",
        )

    clean_request_id = str(request_id or "").strip()
    norm_decision = str(decision or "").strip().lower()
    if not clean_request_id or norm_decision not in {"approve", "reject"}:
        raise AdminOpsError(
            "bad_request",
            "Invalid approval payload",
            error_code="invalid_approval_payload",
        )

    clean_notes = (notes or "").strip() or None
    try:
        if norm_decision == "approve":
            return await pulsarr.approve_request(clean_request_id, notes=clean_notes)
        return await pulsarr.reject_request(clean_request_id, notes=clean_notes)
    except IntegrationError as exc:
        if exc.status_code == 404:
            raise AdminOpsError(
                "not_found",
                str(exc),
                public_message=exc.public_message,
                cause=exc,
                error_code="approval_not_found",
            ) from exc
        raise AdminOpsError(
            "upstream",
            str(exc),
            public_message=exc.public_message,
            cause=exc,
            error_code="approval_action_failed",
        ) from exc


# ---------------------------------------------------------------------------
# 4. Stuck-download remediation
# ---------------------------------------------------------------------------


async def _execute_arr_blocklist_and_research(
    client: Any,
    action: str,
    qids: list[int],
    item_id: int | None = None,
    episode_ids: list[int] | None = None,
) -> dict[str, Any]:
    """Delete secondary season-pack queue items, then blocklist & research primary."""
    try:
        with scoped_request_deadline(ARR_BLOCKLIST_DEADLINE_SECONDS):
            # Delete any secondary records sharing a season pack first, then blocklist & research once.
            if len(qids) > 1:
                await client.delete_queue_items(
                    qids[1:], remove_from_client=True, blocklist=True
                )
            res = await client.blocklist_and_research(
                qids[0],
                item_id=item_id,
                episode_ids=episode_ids or None,
            )
    except IntegrationError as exc:
        raise AdminOpsError(
            "upstream",
            str(exc),
            public_message=exc.public_message,
            cause=exc,
            error_code="blocklist_failed",
        ) from exc

    if not res.get("ok"):
        raise AdminOpsError(
            "upstream",
            "Failed to blocklist queue item",
            error_code="blocklist_failed",
        )
    return {
        "ok": True,
        "action": action,
        "service": client.name,
        "queue_ids": qids,
        "result": res,
    }


async def remediate_download(
    *,
    action: str,
    queue_id: int | None = None,
    queue_ids: list[int] | None = None,
    media_type: str | None = None,
    item_id: int | None = None,
    episode_ids: list[int] | None = None,
    torrent_hash: str | None = None,
    title: str | None = None,
    allow_queue_lookup: bool = True,
) -> dict[str, Any]:
    """Remediate a stuck download via qBittorrent or Radarr/Sonarr.

    Handles qBittorrent `IntegrationError` consistently and deletes any
    secondary season-pack queue entries before calling `blocklist_and_research`
    on both the direct fast path and the queue-resolution path.
    """
    norm_action = (action or "").strip().lower()
    if norm_action in {"resume_torrent", "reannounce_torrent"}:
        if not qbittorrent.configured:
            raise AdminOpsError(
                "unavailable", "qBittorrent is not configured",
                error_code="qbittorrent_not_configured",
            )

        resolved_hash = (torrent_hash or "").strip().lower()
        if not resolved_hash and title:
            try:
                found = await qbittorrent.find_download(title)
            except IntegrationError as exc:
                raise AdminOpsError(
                    "upstream",
                    str(exc),
                    public_message=exc.public_message,
                    cause=exc,
                    error_code="qbittorrent_action_failed",
                ) from exc
            resolved_hash = str((found or {}).get("hash") or "").strip().lower()
        if not resolved_hash:
            raise AdminOpsError(
                "bad_request", "torrent_hash or matching title is required",
                error_code="torrent_target_required",
            )

        try:
            ok = (
                await qbittorrent.resume_torrent(resolved_hash)
                if norm_action == "resume_torrent"
                else await qbittorrent.reannounce_torrent(resolved_hash)
            )
        except IntegrationError as exc:
            raise AdminOpsError(
                "upstream",
                str(exc),
                public_message=exc.public_message,
                cause=exc,
                error_code="qbittorrent_action_failed",
            ) from exc
        if not ok:
            raise AdminOpsError(
                "upstream", f"qBittorrent {norm_action} failed",
                error_code="qbittorrent_action_failed",
            )
        return {"ok": True, "action": norm_action, "hash": resolved_hash}

    # blocklist_and_research
    if not radarr.configured and not sonarr.configured:
        raise AdminOpsError(
            "unavailable", "Radarr and Sonarr are not configured",
            error_code="arr_not_configured",
        )

    if queue_id is not None and media_type in {"movie", "show"}:
        client = radarr if media_type == "movie" else sonarr
        if not client.configured:
            raise AdminOpsError(
                "unavailable", f"{client.name.capitalize()} is not configured",
                error_code=(
                    "radarr_not_configured" if client.name == "radarr" else "sonarr_not_configured"
                ),
            )
        primary_qid = int(queue_id)
        qids: list[int] = [primary_qid]
        for q in queue_ids or ():
            if q is not None:
                qid = int(q)
                if qid not in qids:
                    qids.append(qid)

        resolved_item_id = item_id
        resolved_episode_ids: list[int] = []
        for eid in episode_ids or ():
            if eid is not None:
                ep_int = int(eid)
                if ep_int not in resolved_episode_ids:
                    resolved_episode_ids.append(ep_int)

        target_hash = (torrent_hash or "").strip().lower()
        if media_type == "show" and len(qids) < 2 and target_hash and allow_queue_lookup:
            try:
                queue_records = await client.get_queue()
            except IntegrationError as exc:
                log_integration_failure(
                    log,
                    f"Failed to fetch {client.name} queue during fast-path sibling lookup",
                    exc,
                )
            else:
                for rec in queue_records or []:
                    if str(rec.get("downloadId") or "").strip().lower() != target_hash:
                        continue
                    rec_qid = rec.get("id")
                    if rec_qid is not None:
                        qid = int(rec_qid)
                        if qid not in qids:
                            qids.append(qid)
                    if resolved_item_id is None:
                        resolved_item_id = rec.get("seriesId") or (
                            rec.get("series") or {}
                        ).get("id")
                    ep_id = rec.get("episodeId") or (rec.get("episode") or {}).get("id")
                    if ep_id is not None:
                        ep_int = int(ep_id)
                        if ep_int not in resolved_episode_ids:
                            resolved_episode_ids.append(ep_int)

        return await _execute_arr_blocklist_and_research(
            client, norm_action, qids, resolved_item_id, resolved_episode_ids
        )

    if not allow_queue_lookup:
        raise AdminOpsError(
            "bad_request", "Missing Arr queue id or media type.",
            error_code="queue_item_missing_id",
        )

    # Resolve matching queue record(s) from Radarr/Sonarr by queue_id, torrent_hash, or title.
    target_hash = (torrent_hash or "").strip().lower()
    target_title = (title or "").strip()

    arr_queries: list[tuple[Any, str]] = []
    if radarr.configured and media_type in {None, "movie"}:
        arr_queries.append((radarr, "movie"))
    if sonarr.configured and media_type in {None, "show"}:
        arr_queries.append((sonarr, "show"))

    candidates: list[tuple[Any, str, dict[str, Any]]] = []
    arr_errors: list[IntegrationError] = []
    if arr_queries:
        queue_results = await asyncio.gather(
            *(client.get_queue() for client, _ in arr_queries),
            return_exceptions=True,
        )
        for (client, mtype), result in zip(arr_queries, queue_results):
            if isinstance(result, IntegrationError):
                log_integration_failure(
                    log,
                    f"Failed to fetch {client.name} queue during remediation",
                    result,
                )
                arr_errors.append(result)
                continue
            if isinstance(result, Exception):
                raise result
            for rec in result or []:
                candidates.append((client, mtype, rec))

    if arr_queries and len(arr_errors) == len(arr_queries):
        detail = "; ".join(exc.public_message for exc in arr_errors)
        raise AdminOpsError(
            "upstream",
            detail,
            public_message=detail,
            cause=arr_errors[0],
            error_code="arr_queue_load_failed",
        ) from arr_errors[0]

    matched: list[tuple[Any, str, dict[str, Any]]] = []
    for client, mtype, rec in candidates:
        if queue_id is not None and rec.get("id") == queue_id:
            matched.append((client, mtype, rec))
        elif (
            target_hash
            and str(rec.get("downloadId") or "").strip().lower() == target_hash
        ):
            matched.append((client, mtype, rec))
        elif target_title:
            entity = rec.get("movie" if mtype == "movie" else "series") or {}
            rec_title = str(entity.get("title") or rec.get("title") or "")
            if rec_title and _matches_title(target_title, rec_title):
                matched.append((client, mtype, rec))

    if not matched:
        if arr_errors:
            detail = "; ".join(exc.public_message for exc in arr_errors)
            raise AdminOpsError(
                "upstream",
                detail,
                public_message=detail,
                cause=arr_errors[0],
                error_code="arr_queue_load_failed",
            ) from arr_errors[0]
        raise AdminOpsError(
            "not_found", "Matching queue item not found",
            error_code="queue_item_not_found",
        )

    primary_client, primary_type, first_rec = matched[0]
    same_client = [(c, r) for c, _, r in matched if c is primary_client]
    qids = [int(r["id"]) for _, r in same_client if r.get("id") is not None]
    if not qids:
        raise AdminOpsError(
            "not_found", "Queue item has no id",
            error_code="queue_item_missing_id",
        )

    resolved_item_id = item_id
    if resolved_item_id is None:
        if primary_type == "movie":
            resolved_item_id = first_rec.get("movieId") or (
                first_rec.get("movie") or {}
            ).get("id")
        else:
            resolved_item_id = first_rec.get("seriesId") or (
                first_rec.get("series") or {}
            ).get("id")

    ep_ids = list(episode_ids or [])
    if primary_type == "show" and not ep_ids:
        for _, r in same_client:
            ep_id = r.get("episodeId") or (r.get("episode") or {}).get("id")
            if ep_id is not None:
                ep_ids.append(int(ep_id))

    return await _execute_arr_blocklist_and_research(
        primary_client, norm_action, qids, resolved_item_id, ep_ids
    )


# ---------------------------------------------------------------------------
# 5. Plex user invite & welcome email
# ---------------------------------------------------------------------------


async def invite_plex_user_and_welcome(
    *,
    identifier: str = "",
    email: str | None = None,
    library_section_ids: list[int] | None = None,
    send_plex_invite: bool = True,
    send_welcome_email: bool = True,
    locale: str | None = None,
) -> dict[str, Any]:
    """Invite a user to Plex and/or send the welcome email with partial-success reporting."""
    clean_identifier = (identifier or "").strip()
    explicit_email = (email or "").strip() or None

    if send_plex_invite and not clean_identifier:
        raise AdminOpsError(
            "bad_request", "Plex username or email is required.",
            error_code="invite_identifier_required",
        )
    if not send_plex_invite and not send_welcome_email:
        raise AdminOpsError(
            "bad_request",
            "Select at least one action (Plex invite or welcome email).",
            error_code="invite_action_required",
        )

    plex_invited = False
    plex_status: str | None = None
    resolved_username: str | None = (
        clean_identifier if clean_identifier and "@" not in clean_identifier else None
    )
    resolved_email: str | None = explicit_email or (
        clean_identifier if "@" in clean_identifier else None
    )

    if send_plex_invite:
        try:
            invite_res = await onboarding.invite_plex_user(
                identifier=clean_identifier,
                library_section_ids=library_section_ids,
            )
        except IntegrationError as exc:
            category: ErrorCategory = (
                "not_found"
                if exc.status_code == 404
                else "unprocessable"
                if exc.status_code == 422
                else "upstream"
            )
            raise AdminOpsError(
                category,
                str(exc),
                public_message=exc.public_message,
                cause=exc,
                error_code=(
                    "plex_user_not_found"
                    if exc.status_code == 404
                    else "plex_invite_invalid"
                    if exc.status_code == 422
                    else "plex_invite_failed"
                ),
            ) from exc

        plex_invited = True
        plex_status = invite_res.get("status")
        if invite_res.get("username"):
            resolved_username = invite_res["username"]
        if not explicit_email and invite_res.get("email"):
            resolved_email = invite_res["email"]

    email_sent = False
    email_reason: str | None = None
    email_error: str | None = None
    if send_welcome_email:
        if not resolved_email or "@" not in resolved_email:
            email_reason = "missing_email"
            if not send_plex_invite:
                raise AdminOpsError(
                    "bad_request",
                    "A valid email address is required to send the welcome guide.",
                    error_code="invite_email_required",
                )
        else:
            try:
                if locale:
                    await onboarding.send_welcome_email(resolved_email, locale=locale)
                else:
                    await onboarding.send_welcome_email(resolved_email)
                email_sent = True
            except IntegrationError as exc:
                log.warning("Welcome email send failed for %s: %s", resolved_email, exc)
                email_reason = "send_failed"
                email_error = str(exc)
                if not send_plex_invite:
                    raise AdminOpsError(
                        "upstream",
                        str(exc),
                        public_message=exc.public_message,
                        cause=exc,
                        error_code="welcome_email_failed",
                    ) from exc

    return {
        "ok": True,
        "plex_invited": plex_invited,
        "plex_status": plex_status,
        "resolved_username": resolved_username,
        "resolved_email": resolved_email,
        "email_sent": email_sent,
        "email_reason": email_reason,
        "email_error": email_error,
    }


# ---------------------------------------------------------------------------
# 6. Escalation reply update & push notification
# ---------------------------------------------------------------------------


async def reply_to_escalation(
    session: Session | None,
    escalation_id: int,
    *,
    status: EscalationStatus | str,
    reply: str | None = None,
) -> dict[str, Any]:
    """Update an escalation's status/reply, commit, and dispatch conditional push notification."""
    clean_reply = (reply or "").strip()

    def _update_escalation(
        db_session: Session,
    ) -> tuple[
        EscalationStatus,
        EscalationStatus,
        bool,
        int | None,
        int,
        str | None,
        str | None,
    ]:
        escalation = db_session.get(Escalation, int(escalation_id))
        if escalation is None:
            raise AdminOpsError(
                "not_found",
                f"Escalation #{escalation_id} was not found.",
                public_message="Escalation not found",
                error_code="escalation_not_found",
                error_params={"id": str(escalation_id)},
            )

        if isinstance(status, EscalationStatus):
            resolved_status = status
        else:
            try:
                resolved_status = EscalationStatus(str(status or "").strip().lower())
            except ValueError as exc:
                raise AdminOpsError(
                    "bad_request", "Invalid escalation status.",
                    error_code="invalid_escalation_status",
                ) from exc

        prev_status = escalation.status
        is_new_reply = bool(clean_reply and clean_reply != (escalation.admin_reply or ""))

        escalation.status = resolved_status
        if clean_reply:
            escalation.admin_reply = clean_reply
            escalation.replied_at = utcnow()
        db_session.add(escalation)
        db_session.commit()

        return (
            prev_status,
            resolved_status,
            is_new_reply,
            escalation.id,
            escalation.user_id,
            escalation.admin_reply,
            ensure_utc(escalation.replied_at).isoformat() if escalation.replied_at else None,
        )

    (
        previous,
        new_status,
        new_reply,
        esc_id,
        esc_user_id,
        esc_admin_reply,
        esc_replied_at,
    ) = await run_with_session(session, _update_escalation)

    status_value = str(getattr(new_status, "value", new_status))
    if new_reply:
        await push.notify_escalation(
            esc_user_id,
            status_value,
            esc_id,
            reply=clean_reply,
        )
    elif previous != new_status:
        # Let the person who reported it know it is being looked at.
        await push.notify_escalation(
            esc_user_id,
            status_value,
            esc_id,
        )

    return {
        "escalation_id": esc_id,
        "status": status_value,
        "admin_reply": esc_admin_reply,
        "replied_at": esc_replied_at,
    }


# ---------------------------------------------------------------------------
# 7. Subtitle timing revert (read-only validation + execution)
# ---------------------------------------------------------------------------


def validate_subtitle_timing_revert(
    session: Session,
    audit_id: int,
    *,
    require_offset: bool = True,
) -> dict[str, Any]:
    """Read-only validation and metadata extraction for reverting a subtitle timing audit."""
    audit = session.get(SharedMutationAudit, int(audit_id))
    if audit is None:
        raise AdminOpsError(
            "not_found",
            f"SharedMutationAudit #{audit_id} was not found.",
            public_message="Mutation audit record not found",
            error_code="mutation_not_found",
        )
    if audit.reverted_at is not None:
        raise AdminOpsError(
            "bad_request",
            f"Mutation #{audit_id} has already been reverted.",
            public_message="This mutation has already been reverted",
            error_code="mutation_already_reverted",
        )
    if audit.kind != "subtitle_timing":
        raise AdminOpsError(
            "bad_request",
            f"Automatic revert is not supported for '{audit.kind}' mutations",
            error_code="mutation_revert_unsupported",
        )

    if not omnisub.configured:
        raise AdminOpsError(
            "unavailable",
            "Omnisub is not configured on this server",
            code="omnisub_unconfigured",
            error_code="omnisub_not_configured",
        )

    data = {
        **_parse_json_dict(audit.detail_json),
        **_parse_json_dict(audit.revert_data_json),
    }

    orig_offset: int | None
    if data.get("offset_ms") is not None:
        orig_offset = int(data["offset_ms"])
    elif data.get("amount_ms") is not None:
        amt = int(data["amount_ms"])
        direction = data.get("direction")
        if direction == "early":
            orig_offset = abs(amt)
        elif direction == "late":
            orig_offset = -abs(amt)
        else:
            orig_offset = amt
    elif require_offset:
        raise AdminOpsError(
            "bad_request",
            "Audit record is missing offset_ms / amount_ms metadata",
            error_code="mutation_missing_offset",
        )
    else:
        orig_offset = 0

    raw_item = data.get("item") if isinstance(data.get("item"), dict) else {}
    item = {
        "media_type": raw_item.get("media_type")
        or audit.media_type
        or data.get("media_type")
        or "movie",
        "title": raw_item.get("title") or audit.title,
        "year": raw_item.get("year")
        if raw_item.get("year") is not None
        else data.get("year"),
        "tmdb_id": raw_item.get("tmdb_id")
        if raw_item.get("tmdb_id") is not None
        else data.get("tmdb_id"),
        "tvdb_id": raw_item.get("tvdb_id")
        if raw_item.get("tvdb_id") is not None
        else data.get("tvdb_id"),
    }

    return {
        "audit": audit,
        "data": data,
        "orig_offset": orig_offset,
        "revert_offset": -orig_offset,
        "item": item,
        "season": data.get("season"),
        "episode": data.get("episode"),
    }


async def revert_subtitle_timing(
    session: Session | None,
    admin: User,
    audit_id: int,
    *,
    override_orig_offset: int | None = None,
    override_item: dict[str, Any] | None = None,
    override_season: int | None = None,
    override_episode: int | None = None,
) -> dict[str, Any]:
    """Validate, negate subtitle timing shift via Omnisub, and stamp the audit record."""
    def _read_and_validate(read_session: Session) -> tuple[int, dict[str, Any], Any, Any]:
        validated = validate_subtitle_timing_revert(
            read_session,
            audit_id,
            require_offset=override_orig_offset is None,
        )
        orig_offset = (
            int(override_orig_offset)
            if override_orig_offset is not None
            else int(validated["orig_offset"])
        )
        revert_offset_val = -orig_offset

        item_val = dict(validated["item"])
        if isinstance(override_item, dict):
            for key in ("media_type", "title", "year", "tmdb_id", "tvdb_id"):
                if override_item.get(key) is not None:
                    item_val[key] = override_item[key]

        season_val = override_season if override_season is not None else validated["season"]
        episode_val = override_episode if override_episode is not None else validated["episode"]
        return revert_offset_val, item_val, season_val, episode_val

    revert_offset, item, season, episode = await run_with_session(session, _read_and_validate)

    try:
        result = await subtitles.shift_timing(item, season, episode, revert_offset)
    except OmnisubError as exc:
        raise AdminOpsError(
            "upstream",
            str(exc),
            public_message=exc.public_message,
            code=exc.code,
            extra=exc.extra,
            cause=exc,
            error_code="subtitle_revert_failed",
        ) from exc

    admin_id = admin.id

    def _stamp_reverted(write_session: Session) -> tuple[int | None, str, int | None]:
        audit = write_session.get(SharedMutationAudit, int(audit_id))
        if audit is None:
            raise AdminOpsError(
                "not_found",
                f"SharedMutationAudit #{audit_id} was not found.",
                public_message="Mutation audit record not found",
                error_code="mutation_not_found",
            )
        audit.reverted_at = utcnow()
        audit.reverted_by_user_id = admin_id
        write_session.add(audit)
        write_session.commit()
        write_session.refresh(audit)
        return (
            audit.id,
            ensure_utc(audit.reverted_at).isoformat(),
            audit.reverted_by_user_id,
        )

    persisted_audit_id, reverted_at_iso, reverted_by_user_id = await run_with_session(
        session, _stamp_reverted
    )

    return {
        "ok": True,
        "audit_id": persisted_audit_id,
        "offset_ms": revert_offset,
        "reverted_at": reverted_at_iso,
        "reverted_by_user_id": reverted_by_user_id,
        "item": item,
        "result": result,
    }


# ---------------------------------------------------------------------------
# 8. Quotas (moved from app.routers.admin)
# ---------------------------------------------------------------------------


MISSING_HELD_CONCURRENCY = 6


async def get_quotas() -> dict[str, Any]:
    """Per-user Pulsarr quota meters and pending-held counts across registered users.

    Users are snapshotted in a short-lived session and any newly discovered
    Pulsarr ids are written back in another, so no SQLite session is held open
    across the Pulsarr calls.
    """
    def _load_user_snapshots(db: Session) -> list[dict[str, Any]]:
        db_users = list(db.exec(select(User).order_by(col(User.username))).all())
        return [
            {
                "id": u.id,
                "username": u.username,
                "role": u.role,
                "plex_uuid": u.plex_uuid,
                "pulsarr_user_id": u.pulsarr_user_id,
                "can_request": bool(getattr(u, "can_request", True)),
            }
            for u in db_users
        ]

    user_snapshots = await run_db(
        _load_user_snapshots,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )

    if not pulsarr.configured:
        return {
            "configured": False,
            "users": [
                {
                    "user_id": u["id"],
                    "username": u["username"],
                    "pulsarr_user_id": u["pulsarr_user_id"],
                    "can_request": u["can_request"],
                    "quota": None,
                }
                for u in user_snapshots
            ],
            "degraded": {},
        }

    def _maintenance_response() -> dict[str, Any]:
        return {
            "configured": True,
            "maintenance": True,
            "users": [
                {
                    "user_id": u["id"],
                    "username": u["username"],
                    "role": u["role"],
                    "pulsarr_user_id": str(u["pulsarr_user_id"]) if u["pulsarr_user_id"] else None,
                    "can_request": u["can_request"],
                    "quota": None,
                    "pending_held": {"movie": 0, "show": 0},
                }
                for u in user_snapshots
            ],
            "degraded": {},
        }

    async def _load() -> dict[str, Any]:
        degraded: dict[str, str] = {}
        breaker_retry_after: int | None = None

        def _record_breaker(exc: CircuitBreakerOpenError) -> None:
            nonlocal breaker_retry_after
            retry_s = max(0, int(exc.retry_after))
            breaker_retry_after = (
                retry_s if breaker_retry_after is None else max(breaker_retry_after, retry_s)
            )

        # Lazily map any unmapped Hub users in a single list_users() call.
        unmapped = [u for u in user_snapshots if not u["pulsarr_user_id"]]
        if unmapped:
            try:
                p_users = await pulsarr.list_users()
                by_uuid = {
                    str(pu.get("plex_uuid") or pu.get("plexUuid") or "").strip().lower(): str(pu["id"])
                    for pu in p_users
                    if isinstance(pu, dict) and pu.get("id") is not None
                }
                by_name: dict[str, str] = {}
                for pu in p_users:
                    if not isinstance(pu, dict) or pu.get("id") is None:
                        continue
                    for field_name in ("name", "username"):
                        val = str(pu.get(field_name) or "").strip().lower()
                        if val:
                            by_name.setdefault(val, str(pu["id"]))
                updates: dict[int, str] = {}
                for u in unmapped:
                    matched_id = by_uuid.get((u["plex_uuid"] or "").strip().lower()) or by_name.get(
                        (u["username"] or "").strip().lower()
                    )
                    if matched_id:
                        u["pulsarr_user_id"] = matched_id
                        if u["id"] is not None:
                            updates[u["id"]] = matched_id
                if updates:
                    def _persist_pulsarr_ids(db: Session) -> None:
                        for uid, matched_id in updates.items():
                            db_user = db.get(User, uid)
                            if db_user is not None:
                                db_user.pulsarr_user_id = matched_id
                                db.add(db_user)
                        db.commit()

                    await run_db(
                        _persist_pulsarr_ids,
                        session_factory=lambda: Session(engine, expire_on_commit=False),
                    )
            except ServiceMaintenanceError:
                log.debug("Admin quotas skipped Pulsarr user mapping (maintenance mode)")
                raise
            except Exception as exc:  # noqa: BLE001
                if isinstance(exc, CircuitBreakerOpenError):
                    _record_breaker(exc)
                sanitized = log_integration_failure(
                    log, "Could not refresh Pulsarr user mappings", exc
                )
                degraded["pulsarr"] = sanitized

        pids = [str(u["pulsarr_user_id"]) for u in user_snapshots if u["pulsarr_user_id"]]
        bulk_map: dict[str, dict[str, Any]] = {}
        bulk_failed = False
        if pids:
            try:
                bulk_map = await pulsarr.get_bulk_quota_status(pids)
            except ServiceMaintenanceError:
                log.debug("Admin quotas skipped bulk quota fetch (Pulsarr in maintenance mode)")
                raise
            except Exception as exc:  # noqa: BLE001
                bulk_failed = True
                if isinstance(exc, CircuitBreakerOpenError):
                    _record_breaker(exc)
                sanitized = log_integration_failure(log, "Bulk quota fetch failed", exc)
                degraded["pulsarr"] = sanitized

        # Ensure pending_held counts exist even when the bulk endpoint returned raw status only,
        # but short-circuit per-user fallback calls if the bulk Pulsarr fetch already failed.
        held_by_pid: dict[str, dict[str, int]] = {}
        if not bulk_failed:
            missing_held_pids = [
                pid
                for pid in pids
                if not (
                    isinstance(bulk_map.get(pid), dict)
                    and (
                        isinstance(bulk_map[pid].get("movie"), dict)
                        or isinstance(bulk_map[pid].get("show"), dict)
                        or "pending_held" in bulk_map[pid]
                    )
                )
            ]
            if missing_held_pids:
                outcome = await run_bounded_batch(
                    missing_held_pids,
                    pulsarr.get_pending_held_count,
                    concurrency=MISSING_HELD_CONCURRENCY,
                )
                if isinstance(outcome.aborted_by, ServiceMaintenanceError):
                    log.debug(
                        "Pending held count batch aborted (Pulsarr in maintenance mode, %d skipped)",
                        outcome.skipped_count,
                    )
                    raise outcome.aborted_by
                if isinstance(outcome.aborted_by, CircuitBreakerOpenError):
                    _record_breaker(outcome.aborted_by)
                    sanitized = log_integration_failure(
                        log,
                        "Pending held count batch aborted",
                        outcome.aborted_by,
                    )
                    degraded.setdefault("pulsarr", sanitized)
                for entry in outcome.succeeded:
                    if isinstance(entry.value, dict):
                        held_by_pid[entry.item] = {
                            "movie": int(entry.value.get("movie") or 0),
                            "show": int(entry.value.get("show") or 0),
                        }
                for entry in outcome.errors:
                    if entry.error is not None:
                        sanitized = log_integration_failure(
                            log,
                            f"Pending held count failed for Pulsarr user {entry.item}",
                            entry.error,
                        )
                        degraded.setdefault("pulsarr", sanitized)

        items: list[dict[str, Any]] = []
        for u in user_snapshots:
            pid = str(u["pulsarr_user_id"]) if u["pulsarr_user_id"] else None
            raw_q = bulk_map.get(pid) if pid else None
            if isinstance(raw_q, dict) and (
                isinstance(raw_q.get("movie"), dict) or isinstance(raw_q.get("show"), dict)
            ):
                held = {
                    "movie": int((raw_q.get("movie") or {}).get("pending_held") or 0),
                    "show": int((raw_q.get("show") or {}).get("pending_held") or 0),
                }
            elif pid and pid in held_by_pid:
                held = held_by_pid[pid]
            elif isinstance(raw_q, dict) and isinstance(raw_q.get("pending_held"), dict):
                held = raw_q["pending_held"]
            else:
                held = {"movie": 0, "show": 0}

            items.append(
                {
                    "user_id": u["id"],
                    "username": u["username"],
                    "role": u["role"],
                    "pulsarr_user_id": pid,
                    "can_request": u["can_request"],
                    "quota": raw_q,
                    "pending_held": held,
                }
            )
        result: dict[str, Any] = {"configured": True, "users": items, "degraded": degraded}
        if breaker_retry_after is not None:
            result["circuit_breaker_open"] = True
            result["retry_after"] = breaker_retry_after
        return result

    return await _run_pulsarr_read(_load, _maintenance_response)


# ---------------------------------------------------------------------------
# 9. Downloads (moved from app.routers.admin)
# ---------------------------------------------------------------------------


async def get_downloads(admin: User) -> dict[str, Any]:
    """All tracked Arr/qBittorrent downloads enriched with queue IDs for admin remediation."""
    if not (qbittorrent.configured or radarr.configured or sonarr.configured):
        return {
            "available": False,
            "active_count": 0,
            "stuck_count": 0,
            "needs_owner_count": 0,
            "downloads": [],
        }

    try:
        telemetry = await downloads_mod.get_filtered_download_telemetry(
            admin,
            include_queue_records=True,
        )
    except IntegrationError as exc:
        raise AdminOpsError(
            "upstream",
            str(exc),
            public_message=exc.public_message,
            cause=exc,
            error_code="downloads_load_failed",
        ) from exc
    except Exception as exc:
        raise AdminOpsError(
            "upstream",
            redact_secrets(str(exc)),
            public_message="[downloads] request failed",
            cause=exc,
            error_code="downloads_load_failed",
        ) from exc

    telemetry.pop("_integration_errors", None)

    for dl in telemetry.get("downloads") or []:
        matches = [m for m in (dl.pop("_arr_records", None) or []) if isinstance(m, dict)]
        if matches:
            first = matches[0]
            qids = [int(m["id"]) for m in matches if m.get("id") is not None]
            dl["queue_ids"] = qids
            dl["queue_id"] = qids[0] if qids else None
            dl["item_id"] = (
                first.get("movieId")
                or (first.get("movie") or {}).get("id")
                or first.get("seriesId")
                or (first.get("series") or {}).get("id")
            )
            ep_ids = [
                int(m.get("episodeId") or (m.get("episode") or {}).get("id"))
                for m in matches
                if (m.get("episodeId") or (m.get("episode") or {}).get("id")) is not None
            ]
            if ep_ids:
                dl["episode_ids"] = ep_ids

    return telemetry
