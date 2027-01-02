"""Live server status.

The dashboard this powers earns its keep independently of the agent: a visible
"6 streams, 2 transcoding, heavy load" answers a large share of "why is it
slow?" before anyone opens the chat.
"""

from __future__ import annotations

import asyncio
import logging

from typing import Any

from fastapi import APIRouter, Depends, Query
from sqlmodel import Session, col, desc, select

from app.agent.gemini import gemini
from app.async_utils import empty_dict, empty_list
from app.auth.deps import get_current_user, require_admin
from app.auth.plex_oauth import plex_tv
from app.config import settings
from app.db import get_session
from app.errors import extract_degradation_metadata
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    DiagnosticClient,
    IntegrationError,
    ServiceMaintenanceError,
    TTL_METADATA,
    async_ttl_cache,
    call_integration,
    format_service_unavailable_reason,
    is_service_in_maintenance,
    log_integration_failure,
    sanitize_error_message,
    scoped_request_deadline,
)
from app.integrations.discord import discord
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import Escalation, Role, User, ensure_utc

log = logging.getLogger(__name__)
router = APIRouter(tags=["status"])

INTEGRATION_CLIENTS: dict[str, DiagnosticClient] = {
    "plex": plex,
    "tautulli": tautulli,
    "radarr": radarr,
    "sonarr": sonarr,
    "pulsarr": pulsarr,
    "qbittorrent": qbittorrent,
    "omnisub": omnisub,
    "maintainerr": maintainerr,
    "gemini": gemini,
    "discord": discord,
    "plex_discover": plex_discover,
    "plex_tv": plex_tv,
}

_SERVICE_LABELS: dict[str, str] = {
    "plex": "Plex",
    "tautulli": "Tautulli",
    "radarr": "Radarr",
    "sonarr": "Sonarr",
    "pulsarr": "Pulsarr",
    "qbittorrent": "qBittorrent",
    "omnisub": "Omnisub",
    "maintainerr": "Maintainerr",
    "gemini": "Gemini",
    "discord": "Discord",
    "plex_discover": "Plex Discover",
    "plex-discover": "Plex Discover",
    "plex_tv": "Plex.tv",
    "plex.tv": "Plex.tv",
}


def resolve_maintenance_key(service: str) -> str:
    """Resolve a registry key (e.g. 'plex_discover') to its client's maintenance key."""
    key = (service or "").strip().lower()
    client = INTEGRATION_CLIENTS.get(key)
    if client is not None:
        return client.name.strip().lower()
    return key


def get_disk_metrics() -> list[dict[str, Any]]:
    """Return free/used/total space and watchdog thresholds for configured drives.

    Isolates probe errors per drive so one disconnected or inaccessible volume
    never crashes the admin dashboard or suppresses healthy drives.
    """
    from app.watchdog import _default_disk_usage, get_disk_thresholds

    disks: list[dict[str, Any]] = []
    for drive, warn_gb, recover_gb in get_disk_thresholds():
        try:
            usage = _default_disk_usage(drive)
        except OSError as exc:
            sanitized = sanitize_error_message(exc.strerror or exc)
            log.warning(
                "Disk metrics probe failed for drive %s: %s",
                drive,
                sanitized,
            )
            disks.append(
                {
                    "path": drive,
                    "total_gb": None,
                    "used_gb": None,
                    "free_gb": None,
                    "warn_gb": warn_gb,
                    "recover_gb": recover_gb,
                    "low": False,
                    "error": sanitized,
                }
            )
            continue
        if usage is None:
            continue
        total_b, used_b, free_b = usage
        free_gb = round(free_b / (1024**3), 2)
        disks.append(
            {
                "path": drive,
                "total_gb": round(total_b / (1024**3), 2),
                "used_gb": round(used_b / (1024**3), 2),
                "free_gb": free_gb,
                "warn_gb": warn_gb,
                "recover_gb": recover_gb,
                "low": free_gb < warn_gb,
            }
        )
    return disks


async def get_arr_health_summary() -> dict[str, Any]:
    """Fetch Radarr & Sonarr /health warnings safely and surface explicit service states."""
    rad_configured = radarr.configured
    son_configured = sonarr.configured
    rad_paused = rad_configured and is_service_in_maintenance("radarr")
    son_paused = son_configured and is_service_in_maintenance("sonarr")

    rad_res, son_res = await asyncio.gather(
        radarr.get_health()
        if (rad_configured and not rad_paused)
        else empty_list(),
        sonarr.get_health()
        if (son_configured and not son_paused)
        else empty_list(),
        return_exceptions=True,
    )

    degraded: dict[str, str] = {}
    for source_name, res in (("radarr", rad_res), ("sonarr", son_res)):
        if isinstance(res, ServiceMaintenanceError):
            log.debug("Arr health check skipped for %s (maintenance mode)", source_name)
            continue
        if isinstance(res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Arr health check failed for {source_name}",
                res,
            )
            degraded[source_name] = sanitized

    def _norm(items: Any) -> list[dict[str, Any]]:
        if not isinstance(items, list):
            return []
        return [
            {
                "type": it.get("type"),
                "message": it.get("message"),
                "source": it.get("source"),
                "wiki_url": it.get("wikiUrl"),
            }
            for it in items
            if isinstance(it, dict)
        ]

    rad_items = _norm(rad_res)
    son_items = _norm(son_res)

    def _service_status(
        configured: bool,
        paused: bool,
        res: Any,
        items: list[dict[str, Any]],
    ) -> str:
        if not configured:
            return "unconfigured"
        if paused or isinstance(res, ServiceMaintenanceError):
            return "maintenance"
        if isinstance(res, Exception):
            return "error"
        if items:
            return "warnings"
        return "healthy"

    return {
        "radarr": rad_items,
        "sonarr": son_items,
        "degraded": degraded,
        "status": {
            "radarr": _service_status(rad_configured, rad_paused, rad_res, rad_items),
            "sonarr": _service_status(son_configured, son_paused, son_res, son_items),
        },
    }


async def _unavailable_server_status(
    telemetry_state: str,
    reason: str,
    *,
    is_admin: bool,
    maintenance: bool = False,
    retry_after: int | None = None,
    arr_health: dict[str, Any] | None = None,
    disks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "available": False,
        "is_online": False,
        "telemetry_state": telemetry_state,
        "app_name": settings.app_name,
        "reason": reason,
    }
    if maintenance:
        payload["maintenance"] = True
    if retry_after is not None:
        payload["retry_after"] = retry_after
    if is_admin:
        if arr_health is None and disks is None:
            arr_health_res, disks_res = await asyncio.gather(
                get_arr_health_summary(),
                asyncio.to_thread(get_disk_metrics),
                return_exceptions=True,
            )
            if isinstance(arr_health_res, BaseException):
                raise arr_health_res
            arr_health = arr_health_res
            if isinstance(disks_res, Exception):
                log_integration_failure(log, "Disk metrics probe failed", disks_res)
                disks = []
            elif isinstance(disks_res, BaseException):
                raise disks_res
            else:
                disks = disks_res
        elif arr_health is None:
            arr_health = await get_arr_health_summary()
        elif disks is None:
            try:
                disks = await asyncio.to_thread(get_disk_metrics)
            except Exception as exc:  # noqa: BLE001
                log_integration_failure(log, "Disk metrics probe failed", exc)
                disks = []
        payload["sessions"] = []
        payload["arr_health"] = arr_health
        payload["disks"] = disks
    return payload


@router.get("")
async def server_status(user: User = Depends(get_current_user)) -> dict:
    """Anonymised, server-wide load for viewers; extended ops metrics for Role.ADMIN.

    Privacy is enforced in `tautulli.get_server_load`, which builds a structure
    containing no usernames or titles at all — regular users never see
    sessions, Arr health, or disk paths.
    """
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}

    if not tautulli.configured:
        return await _unavailable_server_status(
            "unconfigured",
            "Tautulli is not configured",
            is_admin=is_admin,
        )

    if is_service_in_maintenance("tautulli"):
        return await _unavailable_server_status(
            "maintenance",
            "Tautulli is in maintenance mode",
            is_admin=is_admin,
            maintenance=True,
        )

    if not is_admin:
        try:
            load = await tautulli.get_server_load()
        except ServiceMaintenanceError as exc:
            meta = extract_degradation_metadata(exc, service_label="Tautulli")
            return await _unavailable_server_status(
                "maintenance",
                meta.reason,
                is_admin=False,
                maintenance=True,
            )
        except IntegrationError as exc:
            log_integration_failure(log, "Status unavailable", exc)
            meta = extract_degradation_metadata(exc, service_label="Tautulli")
            return await _unavailable_server_status(
                "error",
                meta.reason,
                is_admin=False,
                retry_after=meta.retry_after,
            )

        telemetry_state = "degraded" if load.get("load") == "heavy" else "online"
        return {
            "available": True,
            "is_online": True,
            "telemetry_state": telemetry_state,
            "app_name": settings.app_name,
            **load,
        }

    snapshot_res, arr_health_res, disks_res = await asyncio.gather(
        tautulli.get_activity_snapshot(include_sessions=True, include_identity=True),
        get_arr_health_summary(),
        asyncio.to_thread(get_disk_metrics),
        return_exceptions=True,
    )
    if isinstance(snapshot_res, BaseException) and not isinstance(
        snapshot_res, (ServiceMaintenanceError, IntegrationError)
    ):
        raise snapshot_res
    if isinstance(arr_health_res, BaseException):
        raise arr_health_res
    if isinstance(disks_res, Exception):
        log_integration_failure(log, "Disk metrics probe failed", disks_res)
        disks: list[dict[str, Any]] = []
    elif isinstance(disks_res, BaseException):
        raise disks_res
    else:
        disks = disks_res

    if isinstance(snapshot_res, ServiceMaintenanceError):
        meta = extract_degradation_metadata(snapshot_res, service_label="Tautulli")
        return await _unavailable_server_status(
            "maintenance",
            meta.reason,
            is_admin=True,
            maintenance=True,
            arr_health=arr_health_res,
            disks=disks,
        )
    if isinstance(snapshot_res, IntegrationError):
        log_integration_failure(log, "Status unavailable", snapshot_res)
        meta = extract_degradation_metadata(snapshot_res, service_label="Tautulli")
        return await _unavailable_server_status(
            "error",
            meta.reason,
            is_admin=True,
            retry_after=meta.retry_after,
            arr_health=arr_health_res,
            disks=disks,
        )

    load = snapshot_res["server_load"]
    sessions = snapshot_res["sessions"]
    telemetry_state = "degraded" if load.get("load") == "heavy" else "online"

    return {
        "available": True,
        "is_online": True,
        "telemetry_state": telemetry_state,
        "app_name": settings.app_name,
        **load,
        "sessions": sessions,
        "arr_health": arr_health_res,
        "disks": disks,
    }


@router.get("/me")
async def my_status(user: User = Depends(get_current_user)) -> dict:
    """The caller's own streams, in full detail.

    `tautulli_user_id` comes from the session, never from the request, so a
    user cannot ask for anyone else's sessions.
    """
    if not tautulli.configured or not user.tautulli_user_id:
        return {"sessions": [], "available": False}
    if is_service_in_maintenance("tautulli"):
        return {
            "sessions": [],
            "available": False,
            "maintenance": True,
            "reason": "Tautulli is in maintenance mode",
        }

    try:
        sessions = await tautulli.get_user_sessions(user.tautulli_user_id)
    except ServiceMaintenanceError as exc:
        meta = extract_degradation_metadata(exc, service_label="Tautulli")
        return {
            "sessions": [],
            "available": False,
            **meta.as_dict(),
        }
    except IntegrationError as exc:
        log_integration_failure(log, f"Could not read sessions for {user.username}", exc)
        meta = extract_degradation_metadata(exc, service_label="Tautulli")
        return {
            "sessions": [],
            "available": False,
            **meta.as_dict(),
        }

    return {"available": True, "sessions": sessions}


def _no_downloads(reason: str, *, maintenance: bool = False) -> dict:
    payload: dict[str, Any] = {
        "available": False,
        "reason": reason,
        "downloads": [],
        "total_download_speed": 0,
        "total_download_speed_human": "0 B/s",
        "total_upload_speed": 0,
        "total_upload_speed_human": "0 B/s",
        "active_count": 0,
        "stuck_count": 0,
        "needs_owner_count": 0,
    }
    if maintenance:
        payload["maintenance"] = True
    return payload


@router.get("/downloads")
async def download_status(user: User = Depends(get_current_user)) -> dict:
    """The caller's downloads — in progress and stuck alike.

    Radarr and Sonarr are enough on their own here: an item that finished
    downloading but never made it into the library is a queue problem, and the
    queue still describes it after the torrent is gone.
    """
    from app.integrations.downloads import (
        download_monitoring_configured,
        get_filtered_download_telemetry,
    )

    if not download_monitoring_configured():
        return _no_downloads("Download monitoring is not configured")

    try:
        return await get_filtered_download_telemetry(user)
    except ServiceMaintenanceError:
        return _no_downloads("Download services are in maintenance mode", maintenance=True)
    except IntegrationError as exc:
        log_integration_failure(log, "Download status unavailable", exc)
        if isinstance(exc, CircuitBreakerOpenError):
            label = _SERVICE_LABELS.get(
                (exc.service or "").strip().lower(),
                "Download service",
            )
            return _no_downloads(format_service_unavailable_reason(label, exc))
        return _no_downloads("The download services are not responding")


@async_ttl_cache(ttl=30)
async def _probe_integrations() -> dict[str, dict[str, Any]]:
    """Probe every upstream once, and hold the structured diagnostics briefly.

    The admin dashboard polls this periodically. Caching avoids hammering
    struggling services unless the admin explicitly forces a refresh or runs a
    per-service test.
    """
    results = await asyncio.gather(
        *(client.probe() for client in INTEGRATION_CLIENTS.values())
    )

    return {
        name: result
        for name, result in zip(INTEGRATION_CLIENTS, results, strict=True)
    }


def _update_cached_integration(service: str, result: dict[str, Any]) -> None:
    """Refresh one service's diagnostic entry inside `_probe_integrations`'s TTL cache."""
    cached = _probe_integrations.cache_get()
    if isinstance(cached, dict):
        updated = dict(cached)
        updated[service] = result
        _probe_integrations.cache_set(updated)


async def probe_single_integration(service: str) -> dict[str, Any]:
    """Run a live diagnostic probe for one integration and refresh its cached state."""
    key = service.strip().lower()
    client = INTEGRATION_CLIENTS[key]
    result = await client.probe()
    _update_cached_integration(key, result)
    return result


@router.get("/integrations")
async def integration_health(
    force: bool = Query(default=False),
    _: User = Depends(require_admin),
) -> dict[str, dict[str, Any]]:
    """Live reachability and diagnostics of every upstream. Owner-only."""
    if force:
        _probe_integrations.cache_clear()
    return await _probe_integrations()


_WEB_PLAYERS = {"chrome", "firefox", "edge", "safari", "opera", "plex web"}
_TV_UNSUPPORTED_AUDIO = {"dca", "dts", "truehd"}
_TV_HINTS = ("tizen", "samsung", "webos", "lg", "vidaa", "roku", "android tv", "fire tv", "tv")


async def _analyze_playback_checkup_rows(rows: list[dict[str, Any]] | None) -> dict | None:
    if not rows:
        return None

    transcode_rows = [
        r for r in rows
        if isinstance(r, dict) and (r.get("transcode_decision") or "").lower() == "transcode"
    ]
    if not transcode_rows:
        return None

    row_ids = [r.get("row_id") or r.get("id") for r in transcode_rows[:8]]
    stream_infos = await asyncio.gather(
        *(tautulli.get_stream_data(rid) if rid else empty_dict() for rid in row_ids),
        return_exceptions=True,
    )

    first_breaker_err: CircuitBreakerOpenError | None = None
    first_integration_err: IntegrationError | None = None
    for info in stream_infos:
        if isinstance(info, ServiceMaintenanceError):
            raise info
        if isinstance(info, CircuitBreakerOpenError) and first_breaker_err is None:
            first_breaker_err = info
        elif isinstance(info, IntegrationError) and first_integration_err is None:
            first_integration_err = info
    if first_breaker_err is not None:
        raise first_breaker_err
    if first_integration_err is not None:
        raise first_integration_err

    downscale_devices: list[tuple[str, str, str]] = []
    burn_devices: list[str] = []
    web_devices: list[str] = []
    tv_audio_devices: list[tuple[str, str]] = []

    for row, info in zip(transcode_rows[:8], stream_infos, strict=True):
        sd = info if isinstance(info, dict) else {}
        player = (row.get("player") or row.get("platform") or "Plex").strip()
        platform = (row.get("platform") or "").strip().lower()
        product = (row.get("product") or "").strip().lower()
        src_res = (sd.get("video_full_resolution") or "").strip()
        dst_res = (sd.get("stream_video_full_resolution") or "").strip()
        sub_dec = (sd.get("stream_subtitle_decision") or row.get("subtitle_decision") or "").strip().lower()
        audio_dec = (sd.get("audio_decision") or row.get("audio_decision") or "").strip().lower()
        audio_codec = (sd.get("audio_codec") or "").strip().lower()

        if src_res and dst_res and src_res != dst_res and dst_res in {"480p", "576p", "720p", "SD"}:
            downscale_devices.append((player, src_res, dst_res))
        if sub_dec == "burn":
            burn_devices.append(player)
        is_web = platform in _WEB_PLAYERS or player.lower() in _WEB_PLAYERS
        if is_web:
            web_devices.append(player)
        is_tv = any(h in f"{platform} {player.lower()} {product}" for h in _TV_HINTS) or not is_web
        if audio_dec == "transcode" and audio_codec in _TV_UNSUPPORTED_AUDIO and is_tv:
            tv_audio_devices.append((player, "TrueHD" if audio_codec == "truehd" else "DTS"))

    if len(downscale_devices) >= 2:
        device, from_res, to_res = downscale_devices[0]
        return {
            "kind": "quality_downscale",
            "count": len(downscale_devices),
            "device": device,
            "from_res": from_res,
            "to_res": to_res,
            "guide_id": "playback-quality",
        }
    if len(burn_devices) >= 2:
        return {
            "kind": "subtitle_burn",
            "count": len(burn_devices),
            "device": burn_devices[0],
            "guide_id": "subtitles",
        }
    if len(web_devices) >= 2:
        return {
            "kind": "web_player",
            "count": len(web_devices),
            "device": web_devices[0],
            "guide_id": "getting-started",
        }
    if len(tv_audio_devices) >= 1:
        device, codec = tv_audio_devices[0]
        return {
            "kind": "tv_audio_transcode",
            "count": len(tv_audio_devices),
            "device": device,
            "codec": codec,
            "guide_id": "playback-quality",
        }
    return None


# Shared deadline for GET /status/playback-checkup spanning Tautulli history
# fetch and parallel stream-data lookups. Strictly under frontend
# MULTI_STEP_READ_TIMEOUT_MS (25s) with transport headroom.
PLAYBACK_CHECKUP_DEADLINE_SECONDS = 18.0


@async_ttl_cache(ttl=TTL_METADATA, service="tautulli")
async def _compute_playback_checkup(tautulli_user_id: str) -> dict | None:
    with scoped_request_deadline(PLAYBACK_CHECKUP_DEADLINE_SECONDS):
        rows = await tautulli.get_user_history(tautulli_user_id, length=10, grouping=0)
        return await _analyze_playback_checkup_rows(rows)


@router.get("/playback-checkup")
async def playback_checkup(user: User = Depends(get_current_user)) -> dict:
    """Detect recurring transcodes on the caller's own recent plays."""
    if not tautulli.configured or not user.tautulli_user_id:
        return {"issue": None, "degraded": {}, "maintenance": []}
    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    outcome = await call_integration(
        "tautulli",
        lambda: _compute_playback_checkup(user.tautulli_user_id),
        default=None,
        degraded=degraded,
        maintenance=maintenance,
        logger=log,
        context=f"Playback checkup for {user.username}",
    )
    return {"issue": outcome.value, "degraded": degraded, "maintenance": maintenance}


@router.get("/escalations/mine")
def my_escalations(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """The caller's own reports, including any reply from the owner."""
    rows = session.exec(
        select(Escalation)
        .where(Escalation.user_id == user.id)
        .order_by(desc(col(Escalation.created_at)))
        .limit(10)
    ).all()
    return {
        "escalations": [
            {
                "id": e.id,
                "summary": e.summary,
                "status": e.status,
                "admin_reply": e.admin_reply,
                "replied_at": ensure_utc(e.replied_at).isoformat() if e.replied_at else None,
                "created_at": ensure_utc(e.created_at).isoformat(),
            }
            for e in rows
        ]
    }
