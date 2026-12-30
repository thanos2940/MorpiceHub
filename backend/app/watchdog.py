"""Lightweight background service & disk watchdog posting alerts to Discord and Web Push."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlmodel import Session, col, desc, select

from app import push
from app.config import settings
from app.db import engine, prune_old_rate_limit_events, run_db
from app.supervisor import run_forever, task_health
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    ServiceMaintenanceError,
    get_http_client,
    is_service_in_maintenance,
    sanitize_error_message,
)
from app.integrations.discord import discord
from app.integrations.downloads import (
    get_filtered_download_telemetry,
    user_can_see_media_download,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, RequestAudit, Role, User, WatchdogStateEntry, utcnow
from app.resilience import OutageTracker, run_bounded_batch

log = logging.getLogger(__name__)

WATCHDOG_INTERVAL_SECONDS = 300
THROTTLE_POLL_SECONDS = 60
THROTTLE_INITIAL_DELAY_SECONDS = 45
HEALTH_INITIAL_DELAY_SECONDS = 45
ARR_TAG_SYNC_INTERVAL_SECONDS = 3600
ARR_TAG_SYNC_INITIAL_DELAY_SECONDS = 180
QUALITY_COACH_INTERVAL_SECONDS = 24 * 3600
QUALITY_COACH_INITIAL_DELAY_SECONDS = 600
QUALITY_COACH_COOLDOWN_DAYS = 30
QUALITY_COACH_MIN_PLAYS = 3
BACKUP_STATUS_PATH = Path(r"C:\ServerTools\Scripts\last_backup_status.json")
BACKUP_MAX_AGE_HOURS = 26.0
STRIKES_BEFORE_ALERT = 2
DISK_REALERT_SECONDS = 24 * 3600
LEAVING_SOON_ALERT_DAYS = 7
LEAVING_SOON_AUDIT_LOOKBACK_DAYS = 365
LEAVING_SOON_AUDIT_LIMIT = 5000
HOUSEKEEPING_CONCURRENCY = 5

_TITLE_YEAR_RE = re.compile(r"[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]")
_TITLE_NON_WORD_RE = re.compile(r"[^\w\s]")

_DISK_THRESHOLDS_GB: tuple[tuple[str, float, float], ...] = (
    ("C:\\", 10.0, 12.0),
    ("F:\\", 50.0, 60.0),
)

_LOCAL_HTTP_SERVICES: tuple[tuple[str, str], ...] = (
    ("bazarr", "http://127.0.0.1:6767/bazarr/"),
    ("agregarr", "http://127.0.0.1:7171/api/v1/status"),
    ("prowlarr", "http://127.0.0.1:9696/ping"),
    ("flaresolverr", "http://127.0.0.1:8191/health"),
    ("caddy", "http://127.0.0.1:80/"),
    ("mealie", "http://127.0.0.1:9925/api/app/about"),
)


def parse_disk_thresholds(raw: str | None) -> tuple[tuple[str, float, float], ...]:
    """Parse `path:warn_gb:recover_gb,...` (supports Windows drive letters like `C:\\:10:12`
    as well as plain paths like `/mnt/media` which default to 10/12 GB thresholds).
    """
    if not raw or not raw.strip():
        return _DISK_THRESHOLDS_GB
    parsed: list[tuple[str, float, float]] = []
    for entry in raw.split(","):
        item = entry.strip()
        if not item:
            continue
        parts = item.rsplit(":", 2)
        if len(parts) == 3:
            path, warn_raw, recover_raw = parts
            path = path.strip()
            if not path:
                continue
            try:
                warn_gb = float(warn_raw)
                recover_gb = float(recover_raw)
            except ValueError:
                continue
            parsed.append((path, warn_gb, recover_gb))
        else:
            parsed.append((item, 10.0, 12.0))
    return tuple(parsed) if parsed else _DISK_THRESHOLDS_GB


def get_disk_thresholds() -> tuple[tuple[str, float, float], ...]:
    override = getattr(settings, "watchdog_disk_paths", None)
    if override and str(override).strip():
        return parse_disk_thresholds(str(override))
    return parse_disk_thresholds(getattr(settings, "watchdog_disk_thresholds", None))


def get_local_http_services() -> tuple[tuple[str, str], ...]:
    """Return optional extra local HTTP services to probe.

    On Windows, defaults to `_LOCAL_HTTP_SERVICES` unless overridden via
    `WATCHDOG_LOCAL_SERVICES` (`name=url,...`, or empty string to disable).
    On non-Windows / Docker hosts, defaults to empty unless explicitly configured
    so `127.0.0.1` container probes never emit false outages.
    """
    raw = getattr(settings, "watchdog_local_services", None)
    if raw is not None:
        if not raw.strip():
            return ()
        parsed: list[tuple[str, str]] = []
        for entry in raw.split(","):
            item = entry.strip()
            if not item or "=" not in item:
                continue
            name, url = item.split("=", 1)
            name = name.strip().lower()
            url = url.strip()
            if name and url:
                parsed.append((name, url))
        return tuple(parsed)
    if sys.platform == "win32":
        return _LOCAL_HTTP_SERVICES
    return ()


@dataclass
class WatchdogState:
    failures: dict[str, int] = field(default_factory=dict)
    alerted_down: set[str] = field(default_factory=set)
    disk_alerted_at: dict[str, float] = field(default_factory=dict)
    backup_alerted_at: float | None = None
    qbit_alt_speed_active: bool | None = None
    outages: OutageTracker = field(default_factory=OutageTracker)
    notified_admin_stuck: set[str] = field(default_factory=set)
    notified_admin_approvals: set[str] = field(default_factory=set)
    notified_user_stuck: set[str] = field(default_factory=set)
    notified_user_leaving: set[str] = field(default_factory=set)

    @property
    def qbit_throttle_outage_logged(self) -> bool:
        return self.outages.is_in_outage("qbit_throttle")

    @property
    def qbit_vpn_outage_logged(self) -> bool:
        return self.outages.is_in_outage("qbit_vpn")


_arr_tag_outages = OutageTracker()


@contextmanager
def _suppress_service_outage(
    outages: OutageTracker | None,
    key: str,
    skip_label: str,
    *,
    fail_label: str | None = None,
    target: str | None = None,
) -> Iterator[None]:
    """Suppress maintenance, open-breaker, and transient service errors with transition-only outage logging."""
    effective_fail_label = fail_label or skip_label
    try:
        yield
    except ServiceMaintenanceError:
        if target is not None:
            log.debug("%s skipped for %s (maintenance mode)", skip_label, target)
        else:
            log.debug("%s skipped (maintenance mode)", skip_label)
    except CircuitBreakerOpenError as exc:
        if target is not None:
            log.debug("%s skipped for %s (circuit breaker open): %s", skip_label, target, exc)
        else:
            log.debug("%s skipped (circuit breaker open): %s", skip_label, exc)
    except Exception as exc:  # noqa: BLE001
        if outages is not None:
            if target is not None:
                outages.record_failure(
                    key,
                    log,
                    "%s failed for %s: %s",
                    effective_fail_label,
                    target,
                    exc,
                    repeat_message="%s still failing for %s: %s",
                )
            else:
                outages.record_failure(
                    key,
                    log,
                    "%s failed: %s",
                    effective_fail_label,
                    exc,
                    repeat_message="%s still failing: %s",
                )
        elif target is not None:
            log.warning("%s failed for %s: %s", effective_fail_label, target, exc)
        else:
            log.warning("%s failed: %s", effective_fail_label, exc)


async def _send_discord_watchdog_alert(
    state: WatchdogState,
    alert_label: str,
    *,
    title: str,
    description: str,
    fields: list[dict[str, Any]] | None = None,
    severity: str = "problem",
) -> None:
    """Send a watchdog Discord alert with maintenance, breaker, and outage suppression."""
    if not discord.configured:
        return
    with _suppress_service_outage(state.outages, "discord_alerts", alert_label):
        await discord.send_watchdog_alert(
            title=title,
            description=description,
            fields=fields,
            severity=severity,
        )
        state.outages.record_recovery(
            "discord_alerts",
            log,
            "Watchdog Discord alerts recovered",
        )


def _get_kv(key: str) -> str | None:
    try:
        with Session(engine) as session:
            row = session.get(WatchdogStateEntry, key)
            return row.value if row is not None else None
    except Exception:  # noqa: BLE001 - best-effort persistence
        return None


def _set_kv(key: str, value: str) -> None:
    try:
        with Session(engine) as session:
            row = session.get(WatchdogStateEntry, key)
            if row is None:
                row = WatchdogStateEntry(key=key, value=value, updated_at=utcnow())
            else:
                row.value = value
                row.updated_at = utcnow()
            session.add(row)
            session.commit()
    except Exception as exc:  # noqa: BLE001
        log.debug("Watchdog state persist skipped for %s: %s", key, exc)


def _set_kv_many(entries: dict[str, str]) -> None:
    if not entries:
        return
    try:
        now = utcnow()
        with Session(engine) as session:
            existing = {
                row.key: row
                for row in session.exec(
                    select(WatchdogStateEntry).where(
                        col(WatchdogStateEntry.key).in_(list(entries.keys()))
                    )
                ).all()
            }
            for key, value in entries.items():
                row = existing.get(key)
                if row is None:
                    row = WatchdogStateEntry(key=key, value=value, updated_at=now)
                else:
                    row.value = value
                    row.updated_at = now
                session.add(row)
            session.commit()
    except Exception as exc:  # noqa: BLE001
        log.debug("Watchdog batch state persist skipped for %d keys: %s", len(entries), exc)


def load_persisted_state(state: WatchdogState) -> None:
    """Restore alert cooldowns from SQLite so service restarts never re-spam Discord."""
    raw = _get_kv("alerts_v1")
    if not raw:
        return
    try:
        data = json.loads(raw)
        if not isinstance(data, dict):
            return
        down = data.get("alerted_down")
        if isinstance(down, list):
            state.alerted_down = {str(s) for s in down if s}
            for s in state.alerted_down:
                state.failures[s] = STRIKES_BEFORE_ALERT
        disks = data.get("disk_alerted_at")
        if isinstance(disks, dict):
            state.disk_alerted_at = {str(k): float(v) for k, v in disks.items()}
        bak = data.get("backup_alerted_at")
        if bak is not None:
            state.backup_alerted_at = float(bak)
    except Exception as exc:  # noqa: BLE001
        log.debug("Could not load persisted watchdog state: %s", exc)


def save_persisted_state(state: WatchdogState) -> None:
    """Persist alert cooldown state to SQLite."""
    payload = {
        "alerted_down": sorted(state.alerted_down),
        "disk_alerted_at": state.disk_alerted_at,
        "backup_alerted_at": state.backup_alerted_at,
    }
    _set_kv("alerts_v1", json.dumps(payload, ensure_ascii=False))


async def _ping_http(url: str) -> bool:
    try:
        client = await get_http_client()
        resp = await client.get(url, timeout=5.0, follow_redirects=False)
        return resp.status_code < 500
    except Exception:  # noqa: BLE001 - network probe
        return False


async def _probe_services() -> dict[str, bool]:
    clients = {
        "plex": plex,
        "tautulli": tautulli,
        "radarr": radarr,
        "sonarr": sonarr,
        "pulsarr": pulsarr,
        "qbittorrent": qbittorrent,
        "omnisub": omnisub,
        "maintainerr": maintainerr,
    }
    probes: dict[str, Any] = {
        name: client.ping()
        for name, client in clients.items()
        if client.configured and not is_service_in_maintenance(name)
    }
    for name, url in get_local_http_services():
        if not is_service_in_maintenance(name):
            probes[name] = _ping_http(url)

    names = list(probes.keys())
    results = await asyncio.gather(*(probes[n] for n in names), return_exceptions=True)
    return {
        name: (res is True)
        for name, res in zip(names, results, strict=True)
    }


def _default_disk_usage(path: str) -> tuple[int, int, int] | None:
    try:
        if not Path(path).exists():
            return None
        usage = shutil.disk_usage(path)
    except OSError as exc:
        log.warning(
            "Disk usage probe failed for drive %s: %s",
            path,
            sanitize_error_message(exc),
        )
        return None
    return (usage.total, usage.used, usage.free)


def _norm_title(title: str | None) -> str:
    cleaned = _TITLE_YEAR_RE.sub("", title or "")
    return _TITLE_NON_WORD_RE.sub(" ", cleaned.lower()).strip()


def _all_degraded_are_circuit_breakers(degraded: dict[str, Any]) -> bool:
    """Return True when every degraded service message indicates an open circuit breaker."""
    if not degraded:
        return False
    return all("circuit breaker open" in str(msg).lower() for msg in degraded.values())


async def _check_stuck_downloads_notifications(state: WatchdogState) -> int:
    active_download_services = (
        (radarr.configured and not is_service_in_maintenance("radarr"))
        or (sonarr.configured and not is_service_in_maintenance("sonarr"))
        or (qbittorrent.configured and not is_service_in_maintenance("qbittorrent"))
    )
    if not active_download_services:
        return 0
    any_service_in_maintenance = (
        (radarr.configured and is_service_in_maintenance("radarr"))
        or (sonarr.configured and is_service_in_maintenance("sonarr"))
        or (qbittorrent.configured and is_service_in_maintenance("qbittorrent"))
    )
    sent = 0
    with _suppress_service_outage(
        state.outages,
        "stuck_downloads",
        "Watchdog stuck download notification pass",
    ):
        admin_user = User(
            id=0,
            plex_uuid="watchdog-admin",
            plex_user_id="0",
            username="watchdog",
            role=Role.ADMIN,
        )
        telemetry = await get_filtered_download_telemetry(admin_user, include_tags=True)
        available = telemetry.get("available", True)
        maintenance = bool(telemetry.get("maintenance"))
        raw_degraded = telemetry.get("degraded")
        degraded: dict[str, Any] = raw_degraded if isinstance(raw_degraded, dict) else {}

        if not available:
            if maintenance:
                log.debug("Watchdog stuck download notification pass skipped (maintenance mode)")
                return 0
            detail = (
                "; ".join(f"{svc}: {msg}" for svc, msg in degraded.items())
                or str(telemetry.get("reason") or "download telemetry unavailable")
            )
            if _all_degraded_are_circuit_breakers(degraded):
                log.debug(
                    "Watchdog stuck download notification pass skipped (circuit breaker open): %s",
                    detail,
                )
                return 0
            state.outages.record_failure(
                "stuck_downloads",
                log,
                "Watchdog stuck download notification pass failed: %s",
                detail,
                repeat_message="Watchdog stuck download notification pass still failing: %s",
            )
            return 0

        telemetry_complete = not degraded and not any_service_in_maintenance
        if telemetry_complete:
            state.outages.record_recovery(
                "stuck_downloads",
                log,
                "Watchdog stuck download notification pass recovered",
            )
        downloads = telemetry.get("downloads") or []
        stuck_downloads = [dl for dl in downloads if dl.get("stuck")]
        active_admin_stuck: set[str] = set()
        newly_admin_stuck: list[dict[str, Any]] = []
        for dl in stuck_downloads:
            if not dl.get("needs_owner"):
                continue
            ident = str(dl.get("hash") or dl.get("title") or dl.get("name") or "unknown")
            key = f"{ident}:{dl.get('stuck_reason') or 'unknown'}"
            active_admin_stuck.add(key)
            if key not in state.notified_admin_stuck:
                newly_admin_stuck.append(dl)

        if telemetry_complete:
            state.notified_admin_stuck &= active_admin_stuck
        if newly_admin_stuck:
            for dl in newly_admin_stuck:
                ident = str(dl.get("hash") or dl.get("title") or dl.get("name") or "unknown")
                state.notified_admin_stuck.add(f"{ident}:{dl.get('stuck_reason') or 'unknown'}")
            titles = ", ".join(str(d.get("title") or d.get("name") or "?") for d in newly_admin_stuck[:3])
            suffix = f" (+{len(newly_admin_stuck) - 3})" if len(newly_admin_stuck) > 3 else ""
            sent += await push.notify_admins(
                template_key="admin_stuck_downloads",
                body=f"{titles}{suffix}",
                url="/admin?tab=downloads",
                tag="admin-stuck-downloads",
                count=len(newly_admin_stuck),
            )
            await _send_discord_watchdog_alert(
                state,
                "Watchdog stuck download Discord alert",
                title=f"Stuck download(s) need attention ({len(newly_admin_stuck)})",
                description="One or more downloads require owner intervention.",
                fields=[
                    {
                        "name": str(d.get("title") or d.get("name") or "Download")[:256],
                        "value": str(d.get("stuck_reason") or "unknown")[:1024],
                        "inline": True,
                    }
                    for d in newly_admin_stuck[:6]
                ],
                severity="degraded",
            )

        if not stuck_downloads:
            if telemetry_complete:
                state.notified_user_stuck.clear()
            return sent

        def _load_eligible_users(session: Session) -> list[User]:
            regular_users = session.exec(select(User).where(User.role != Role.ADMIN)).all()
            regular_user_ids = [u.id for u in regular_users if u.id is not None]
            subscribed_ids = (
                set(
                    session.exec(
                        select(PushSubscription.user_id)
                        .where(col(PushSubscription.user_id).in_(regular_user_ids))
                        .distinct()
                    ).all()
                )
                if regular_user_ids
                else set()
            )
            return [u for u in regular_users if u.id is not None and u.id in subscribed_ids]

        eligible_users = await run_db(
            _load_eligible_users, session_factory=lambda: Session(engine)
        )
        arr_configured = radarr.configured or sonarr.configured
        if arr_configured:
            candidate_downloads: list[tuple[dict[str, Any], set[int] | None]] = []
            for dl in stuck_downloads:
                raw_tags = dl.get("_tags")
                if not raw_tags:
                    continue
                tag_set = set(raw_tags)
                if tag_set:
                    candidate_downloads.append((dl, tag_set))
        else:
            candidate_downloads = [(dl, dl.get("_tags")) for dl in stuck_downloads]

        radarr_tags_by_user: dict[str, set[int]] = {}
        sonarr_tags_by_user: dict[str, set[int]] = {}
        tag_lookups_complete = telemetry_complete

        async def _fetch_service_tags(
            service_key: str,
            service_label: str,
            client: Any,
            usernames: list[str],
        ) -> tuple[dict[str, set[int]], bool]:
            if is_service_in_maintenance(service_key):
                log.debug("Watchdog %s tag lookup skipped (maintenance mode)", service_label)
                return {}, False
            if not client.is_available():
                log.debug(
                    "Watchdog %s tag lookup skipped (%s)",
                    service_label,
                    client.unavailable_reason(),
                )
                return {}, False
            tags_map: dict[str, set[int]] = {}
            ok = False
            with _suppress_service_outage(
                state.outages,
                f"stuck_downloads:{service_key}_tags",
                f"Watchdog {service_label} tag lookup",
            ):
                tags_map = await client.get_user_tag_ids_map(usernames)
                state.outages.record_recovery(
                    f"stuck_downloads:{service_key}_tags",
                    log,
                    f"Watchdog {service_label} tag lookup recovered",
                )
                ok = True
            return tags_map, ok

        if arr_configured and eligible_users and candidate_downloads:
            usernames = [u.username for u in eligible_users if (u.username or "").strip()]
            need_radarr = radarr.configured and any(
                dl.get("media_type") in {"movie", None} for dl, _ in candidate_downloads
            )
            need_sonarr = sonarr.configured and any(
                dl.get("media_type") in {"show", None} for dl, _ in candidate_downloads
            )
            if usernames and (need_radarr or need_sonarr):
                tag_tasks: list[tuple[str, Any]] = []
                if need_radarr:
                    tag_tasks.append(
                        ("radarr", _fetch_service_tags("radarr", "Radarr", radarr, usernames))
                    )
                if need_sonarr:
                    tag_tasks.append(
                        ("sonarr", _fetch_service_tags("sonarr", "Sonarr", sonarr, usernames))
                    )
                tag_results = await asyncio.gather(*(coro for _, coro in tag_tasks))
                for (svc_key, _), (svc_tags, svc_ok) in zip(tag_tasks, tag_results, strict=True):
                    if svc_key == "radarr":
                        radarr_tags_by_user = svc_tags
                    else:
                        sonarr_tags_by_user = svc_tags
                    if not svc_ok:
                        tag_lookups_complete = False

        active_user_stuck: set[str] = set()
        to_notify: list[tuple[int, str, str, str | None]] = []
        for u in eligible_users:
            if u.id is None:
                continue
            uname = (u.username or "").strip().lower()
            user_radarr_tags = radarr_tags_by_user.get(uname, set()) if arr_configured else None
            user_sonarr_tags = sonarr_tags_by_user.get(uname, set()) if arr_configured else None
            for dl, dl_tags in candidate_downloads:
                try:
                    can_see = await user_can_see_media_download(
                        u,
                        dl.get("media_type"),
                        dl_tags,
                        radarr_user_tags=user_radarr_tags,
                        sonarr_user_tags=user_sonarr_tags,
                    )
                except Exception as exc:  # noqa: BLE001
                    tag_lookups_complete = False
                    log.debug("Watchdog user download check skipped for %s: %s", u.username, exc)
                    break
                if not can_see:
                    continue
                ident = str(dl.get("hash") or dl.get("title") or dl.get("name") or "unknown")
                reason = str(dl.get("stuck_reason") or "unknown")
                ukey = f"{u.id}:{ident}:{reason}"
                active_user_stuck.add(ukey)
                if ukey not in state.notified_user_stuck:
                    state.notified_user_stuck.add(ukey)
                    to_notify.append(
                        (
                            u.id,
                            str(dl.get("title") or dl.get("name") or "Download"),
                            reason,
                            u.locale,
                        )
                    )

        if to_notify:
            sem = asyncio.Semaphore(HOUSEKEEPING_CONCURRENCY)

            async def _notify_stuck(
                user_id: int, title: str, reason: str, locale: str | None
            ) -> int:
                async with sem:
                    return await push.notify_user_stuck_download(
                        user_id, title, reason, locale=locale
                    )

            push_results = await asyncio.gather(
                *(
                    _notify_stuck(uid, title, reason, locale)
                    for uid, title, reason, locale in to_notify
                ),
                return_exceptions=True,
            )
            for (uid, _title, _reason, _locale), res in zip(to_notify, push_results, strict=True):
                if isinstance(res, Exception):
                    log.warning("Watchdog stuck download push failed for user %s: %s", uid, res)
                else:
                    sent += int(res)

        if telemetry_complete and tag_lookups_complete:
            state.notified_user_stuck &= active_user_stuck
    return sent


async def _check_pending_approvals_notifications(state: WatchdogState) -> int:
    if not pulsarr.configured or is_service_in_maintenance("pulsarr"):
        return 0
    sent = 0
    with _suppress_service_outage(
        state.outages,
        "pending_approvals",
        "Watchdog approval notification pass",
    ):
        approvals = await pulsarr.get_all_pending_approvals()
        state.outages.record_recovery(
            "pending_approvals",
            log,
            "Watchdog approval notification pass recovered",
        )
        active_keys: set[str] = set()
        newly_pending: list[dict[str, Any]] = []
        for req in approvals:
            key = str(req.get("id") or f"{req.get('user_id')}:{req.get('title')}")
            active_keys.add(key)
            if key not in state.notified_admin_approvals:
                newly_pending.append(req)
        state.notified_admin_approvals &= active_keys

        if newly_pending:
            for req in newly_pending:
                state.notified_admin_approvals.add(
                    str(req.get("id") or f"{req.get('user_id')}:{req.get('title')}")
                )
            titles = ", ".join(
                f"{r.get('title') or '?'} ({r.get('username') or '?'})"
                for r in newly_pending[:3]
            )
            suffix = f" (+{len(newly_pending) - 3})" if len(newly_pending) > 3 else ""
            sent += await push.notify_admins(
                template_key="admin_pending_approvals",
                body=f"{titles}{suffix}",
                url="/admin?tab=approvals",
                tag="admin-pulsarr-approvals",
                count=len(newly_pending),
            )
            await _send_discord_watchdog_alert(
                state,
                "Watchdog approval Discord alert",
                title=f"New pending request approval(s) ({len(newly_pending)})",
                description="Waiting for owner approval in MorpiceHub Admin.",
                fields=[
                    {
                        "name": str(r.get("title") or "Request")[:256],
                        "value": f"By {r.get('username') or '?'} ({r.get('media_type') or 'media'})",
                        "inline": True,
                    }
                    for r in newly_pending[:6]
                ],
                severity="degraded",
            )
    return sent


async def _check_leaving_soon_notifications(state: WatchdogState) -> int:
    if not maintainerr.configured or is_service_in_maintenance("maintainerr"):
        return 0
    sent = 0
    with _suppress_service_outage(
        state.outages,
        "leaving_soon",
        "Watchdog leaving-soon notification pass",
    ):
        leaving = await maintainerr.get_leaving_soon()
        state.outages.record_recovery(
            "leaving_soon",
            log,
            "Watchdog leaving-soon notification pass recovered",
        )
        expiring = [
            it
            for it in (leaving or [])
            if it.get("days_left") is not None and int(it["days_left"]) <= LEAVING_SOON_ALERT_DAYS
        ]
        if not expiring:
            state.notified_user_leaving.clear()
            return 0

        expiring_entries: list[tuple[str, str, str, int]] = []
        for item in expiring:
            item_title = str(item.get("title") or "").strip()
            norm = _norm_title(item_title)
            if not norm:
                continue
            ms_id = str(item.get("media_server_id") or norm)
            expiring_entries.append((item_title, norm, ms_id, int(item["days_left"])))

        if not expiring_entries:
            state.notified_user_leaving.clear()
            return 0

        audit_cutoff = utcnow() - timedelta(days=LEAVING_SOON_AUDIT_LOOKBACK_DAYS)

        def _load_users_and_audits(session: Session) -> tuple[list[tuple[int, str | None]], list[tuple[int | None, str | None]]]:
            u_rows = [
                (uid, pulsarr_uid)
                for uid, pulsarr_uid in session.exec(
                    select(User.id, User.pulsarr_user_id)
                ).all()
                if uid is not None
            ]
            a_rows = list(
                session.exec(
                    select(RequestAudit.user_id, RequestAudit.title)
                    .where(
                        RequestAudit.result != "cancelled",
                        RequestAudit.created_at >= audit_cutoff,
                    )
                    .order_by(desc(RequestAudit.created_at))
                    .limit(LEAVING_SOON_AUDIT_LIMIT)
                ).all()
            )
            return u_rows, a_rows

        user_rows, audit_rows = await run_db(
            _load_users_and_audits, session_factory=lambda: Session(engine)
        )

        titles_by_user: dict[int, set[str]] = {}
        for user_id, title in audit_rows:
            if user_id is not None and title:
                titles_by_user.setdefault(user_id, set()).add(_norm_title(title))

        incomplete_users: set[int] = set()
        watchlist_users = [(uid, puid) for uid, puid in user_rows if puid]
        if pulsarr.configured and watchlist_users:
            if not pulsarr.is_available():
                log.debug(
                    "Watchdog leaving-soon Pulsarr watchlist lookups skipped (%s)",
                    pulsarr.unavailable_reason(),
                )
                incomplete_users.update(uid for uid, _ in watchlist_users)
            else:
                async def _fetch_watchlist(entry: tuple[int, str]) -> tuple[int, set[str]]:
                    uid, puid = entry
                    wl = await pulsarr.get_user_watchlist(puid)
                    wl_titles: set[str] = set()
                    for w in wl or []:
                        wt = w.get("title") or w.get("contentTitle")
                        if wt:
                            wl_titles.add(_norm_title(str(wt)))
                    return uid, wl_titles

                watchlist_outcome = await run_bounded_batch(
                    watchlist_users,
                    _fetch_watchlist,
                    concurrency=HOUSEKEEPING_CONCURRENCY,
                )
                if watchlist_outcome.aborted:
                    log.debug(
                        "Watchdog leaving-soon Pulsarr watchlist batch aborted (%s), skipped=%d",
                        watchlist_outcome.aborted_by,
                        watchlist_outcome.skipped_count,
                    )
                for item_outcome in watchlist_outcome.items:
                    uid = item_outcome.item[0]
                    if item_outcome.ok and item_outcome.value is not None:
                        _, wl_titles = item_outcome.value
                        if wl_titles:
                            titles_by_user.setdefault(uid, set()).update(wl_titles)
                    else:
                        incomplete_users.add(uid)
                        if item_outcome.error is not None:
                            log.debug(
                                "Watchdog leaving-soon watchlist fetch failed for user %s: %s",
                                uid,
                                item_outcome.error,
                            )

        sem = asyncio.Semaphore(HOUSEKEEPING_CONCURRENCY)

        async def _process_user(user_id: int) -> tuple[set[str], int]:
            user_titles = set(titles_by_user.get(user_id, set()))
            if not user_titles:
                return set(), 0

            user_active: set[str] = set()
            to_notify: list[tuple[str, int]] = []
            for item_title, norm, ms_id, days_left in expiring_entries:
                if norm not in user_titles:
                    continue
                lkey = f"{user_id}:{ms_id}"
                user_active.add(lkey)
                if lkey not in state.notified_user_leaving:
                    state.notified_user_leaving.add(lkey)
                    to_notify.append((item_title, days_left))

            user_sent = 0
            if to_notify:
                async def _notify_one(title_str: str, days: int) -> int:
                    async with sem:
                        return await push.notify_user_leaving_soon(user_id, title_str, days)

                push_results = await asyncio.gather(
                    *(_notify_one(title_str, days) for title_str, days in to_notify),
                    return_exceptions=True,
                )
                for res in push_results:
                    if isinstance(res, Exception):
                        log.warning("Watchdog leaving-soon push failed for user %s: %s", user_id, res)
                    else:
                        user_sent += int(res)
            return user_active, user_sent

        active_leaving: set[str] = set()
        results = await asyncio.gather(
            *(_process_user(uid) for uid, _ in user_rows),
            return_exceptions=True,
        )
        for (uid, _), res in zip(user_rows, results, strict=True):
            if isinstance(res, Exception):
                incomplete_users.add(uid)
                log.warning("Watchdog leaving-soon user pass failed: %s", res)
                continue
            user_active, user_sent = res
            active_leaving |= user_active
            sent += user_sent

        if incomplete_users:
            preserved_prefixes = tuple(f"{uid}:" for uid in incomplete_users)
            stale_keys = {
                key
                for key in state.notified_user_leaving
                if key not in active_leaving and not key.startswith(preserved_prefixes)
            }
            state.notified_user_leaving -= stale_keys
        else:
            state.notified_user_leaving &= active_leaving
    return sent


async def watchdog_check_once(
    state: WatchdogState,
    *,
    service_prober: Callable[[], Any] = _probe_services,
    disk_reader: Callable[[str], tuple[int, int, int] | None] = _default_disk_usage,
    now: float | None = None,
) -> dict[str, Any]:
    """Run one health + disk + proactive alert check pass."""
    ts = time.time() if now is None else now
    statuses: dict[str, bool] = await service_prober()

    newly_down: list[str] = []
    recovered: list[str] = []

    # Quietly clear strikes/down-alert state for any service currently in maintenance
    # so enabling maintenance never fires outage or false recovery alerts.
    for tracked in list(set(state.failures) | set(state.alerted_down)):
        if is_service_in_maintenance(tracked):
            state.failures[tracked] = 0
            state.alerted_down.discard(tracked)

    for name, ok in statuses.items():
        if is_service_in_maintenance(name):
            state.failures[name] = 0
            state.alerted_down.discard(name)
            continue
        if ok:
            state.failures[name] = 0
            if name in state.alerted_down:
                state.alerted_down.remove(name)
                recovered.append(name)
        else:
            count = state.failures.get(name, 0) + 1
            state.failures[name] = count
            if count >= STRIKES_BEFORE_ALERT and name not in state.alerted_down:
                state.alerted_down.add(name)
                newly_down.append(name)

    low_disks: list[tuple[str, float, float]] = []
    recovered_disks: list[tuple[str, float]] = []

    thresholds = get_disk_thresholds()
    disk_results = await asyncio.gather(
        *(asyncio.to_thread(disk_reader, drive) for drive, _, _ in thresholds),
        return_exceptions=True,
    )
    for (drive, warn_gb, recover_gb), usage in zip(thresholds, disk_results, strict=True):
        if isinstance(usage, BaseException):
            if not isinstance(usage, Exception):
                raise usage
            log.warning(
                "Watchdog disk probe failed for drive %s: %s",
                drive,
                sanitize_error_message(usage),
            )
            continue
        if usage is None:
            continue
        _total, _used, free_bytes = usage
        free_gb = round(free_bytes / (1024**3), 2)
        last_alert = state.disk_alerted_at.get(drive)

        if free_gb < warn_gb:
            if last_alert is None or (ts - last_alert) >= DISK_REALERT_SECONDS:
                state.disk_alerted_at[drive] = ts
                low_disks.append((drive, free_gb, warn_gb))
        elif last_alert is not None and free_gb >= recover_gb:
            del state.disk_alerted_at[drive]
            recovered_disks.append((drive, free_gb))

    alert_coros: list[Any] = []
    if newly_down:
        alert_coros.append(
            _send_discord_watchdog_alert(
                state,
                "Watchdog down alert",
                title=f"Service(s) unreachable: {', '.join(newly_down)}",
                description=(
                    "Failed 2 consecutive health checks (every 5 minutes)."
                ),
                fields=[
                    {"name": s.capitalize(), "value": "Unreachable", "inline": True}
                    for s in newly_down
                ],
                severity="problem",
            )
        )

    if recovered:
        alert_coros.append(
            _send_discord_watchdog_alert(
                state,
                "Watchdog recovery alert",
                title=f"Service(s) recovered: {', '.join(recovered)}",
                description="Responding normally again.",
                fields=[
                    {"name": s.capitalize(), "value": "Online", "inline": True}
                    for s in recovered
                ],
                severity="ok",
            )
        )

    if low_disks:
        alert_coros.append(
            _send_discord_watchdog_alert(
                state,
                "Watchdog disk alert",
                title="Low disk space warning",
                description="Free space dropped below watchdog threshold.",
                fields=[
                    {
                        "name": f"Drive {drv}",
                        "value": f"**{fgb:.2f} GB** free (threshold {wgb:.0f} GB)",
                        "inline": True,
                    }
                    for drv, fgb, wgb in low_disks
                ],
                severity="degraded",
            )
        )

    if recovered_disks:
        alert_coros.append(
            _send_discord_watchdog_alert(
                state,
                "Watchdog disk recovery alert",
                title="Disk space recovered",
                description="Free space is back above threshold.",
                fields=[
                    {"name": f"Drive {drv}", "value": f"{fgb:.2f} GB free", "inline": True}
                    for drv, fgb in recovered_disks
                ],
                severity="ok",
            )
        )

    if alert_coros:
        await asyncio.gather(*alert_coros, return_exceptions=True)

    proactive_results = await asyncio.gather(
        _check_stuck_downloads_notifications(state),
        _check_pending_approvals_notifications(state),
        _check_leaving_soon_notifications(state),
        return_exceptions=True,
    )
    proactive_total = 0
    for label, res in zip(
        ("stuck_downloads", "pending_approvals", "leaving_soon"),
        proactive_results,
        strict=True,
    ):
        if isinstance(res, Exception):
            log.warning("Watchdog %s sweep failed: %s", label, res)
        else:
            proactive_total += int(res)

    return {
        "newly_down": newly_down,
        "recovered": recovered,
        "low_disks": low_disks,
        "recovered_disks": recovered_disks,
        "proactive_pushes": proactive_total,
    }


async def sync_plex_qbit_throttle(state: WatchdogState) -> dict[str, Any]:
    """Dynamically toggle qBittorrent Alt Speed Limits based on active remote Plex streams."""
    qb_active = qbittorrent.configured and not is_service_in_maintenance("qbittorrent")
    plex_active = plex.configured and not is_service_in_maintenance("plex")
    tautulli_active = tautulli.configured and not is_service_in_maintenance("tautulli")
    if not qb_active or not (plex_active or tautulli_active):
        return {"skipped": True, "remote_streams": 0, "changed": False}

    remote_streams: int | None = None
    if plex_active:
        try:
            remote_streams = await plex.get_remote_session_count()
        except Exception as exc:  # noqa: BLE001
            log.debug("Plex remote session check failed, falling back to Tautulli: %s", exc)

    if remote_streams is None and tautulli_active:
        try:
            activity = await tautulli.get_activity()
            sessions = (activity or {}).get("sessions") or []
            remote_streams = sum(
                1
                for s in sessions
                if isinstance(s, dict)
                and str(s.get("location") or "").strip().lower() == "wan"
                and str(s.get("state") or "").strip().lower() != "stopped"
            )
        except Exception as exc:  # noqa: BLE001
            log.debug("Tautulli remote session check failed: %s", exc)

    if remote_streams is None:
        return {"skipped": True, "remote_streams": None, "changed": False}

    want_alt = remote_streams >= 1
    if state.qbit_alt_speed_active is want_alt:
        return {"skipped": False, "remote_streams": remote_streams, "alt_speed": want_alt, "changed": False}

    with _suppress_service_outage(
        state.outages,
        "qbit_throttle",
        "Plex-aware qBittorrent throttle",
        fail_label="Plex-aware qBittorrent throttle update",
    ):
        ok = await qbittorrent.set_speed_limits_mode(1 if want_alt else 0)
        if ok:
            state.outages.record_recovery(
                "qbit_throttle",
                log,
                "Plex-aware qBittorrent throttle recovered: qBittorrent is reachable again",
            )
            state.qbit_alt_speed_active = want_alt
            log.info(
                "Plex-aware qBittorrent throttle: remote_streams=%d -> alt_speed=%s",
                remote_streams,
                "ON" if want_alt else "OFF",
            )
            return {"skipped": False, "remote_streams": remote_streams, "alt_speed": want_alt, "changed": True}
    return {"skipped": False, "remote_streams": remote_streams, "alt_speed": state.qbit_alt_speed_active, "changed": False}


async def sync_qbit_vpn_interface(state: WatchdogState | None = None) -> dict[str, Any]:
    """Auto-rebind qBittorrent to the live ProtonVPN adapter LUID if Windows rotated it.

    Zero IP-leak guarantee: only rebinds when ProtonVPN is configured and actively
    present in qBittorrent's live networkInterfaceList; never falls back to Any/Ethernet.
    """
    if not qbittorrent.configured or is_service_in_maintenance("qbittorrent"):
        return {"skipped": True, "rebound": False}

    def _mark_recovered() -> None:
        if state is not None:
            state.outages.record_recovery(
                "qbit_vpn",
                log,
                "qBittorrent VPN interface check recovered: qBittorrent is reachable again",
            )

    with _suppress_service_outage(
        state.outages if state is not None else None,
        "qbit_vpn",
        "qBittorrent VPN interface check",
    ):
        prefs = await qbittorrent.get_preferences()
        cur_id = str(prefs.get("current_network_interface") or "").strip()
        cur_name = str(prefs.get("current_interface_name") or "").strip()

        if "protonvpn" not in cur_name.lower() and not cur_id.lower().startswith("iftype53_"):
            _mark_recovered()
            return {"skipped": True, "rebound": False}

        ifaces = await qbittorrent.get_network_interfaces()
        target = next(
            (
                item
                for item in ifaces
                if isinstance(item, dict)
                and str(item.get("name") or "").strip().lower() == "protonvpn"
                and str(item.get("value") or "").strip()
            ),
            None,
        )
        if not target:
            # ProtonVPN is currently down/disconnected — never fall back to Any/Ethernet.
            _mark_recovered()
            return {"skipped": False, "rebound": False, "vpn_present": False}

        live_id = str(target["value"]).strip()
        live_name = str(target["name"]).strip()
        if live_id == cur_id:
            _mark_recovered()
            return {"skipped": False, "rebound": False, "vpn_present": True, "interface": live_id}

        await qbittorrent.set_preferences(
            {
                "current_network_interface": live_id,
                "current_interface_name": live_name,
            }
        )
        _mark_recovered()
        log.info(
            "Auto-rebound qBittorrent VPN interface: %s -> %s (%s)",
            cur_id or "<unset>",
            live_id,
            live_name,
        )
        return {
            "skipped": False,
            "rebound": True,
            "vpn_present": True,
            "old_interface": cur_id,
            "new_interface": live_id,
        }
    return {"skipped": True, "rebound": False}


def _read_backup_status_file(path: Path) -> str | None:
    """Read backup status JSON text synchronously; return None if file is missing."""
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8")


async def check_backup_freshness(
    state: WatchdogState,
    *,
    status_path: Path | None = None,
    now_epoch: float | None = None,
) -> dict[str, Any]:
    """Alert to Discord if the nightly backup status file is missing, failed, or stale (>26h)."""
    path = status_path or BACKUP_STATUS_PATH
    now_ts = time.time() if now_epoch is None else now_epoch
    problem: str | None = None
    age_hours: float | None = None

    try:
        raw_text = await asyncio.to_thread(_read_backup_status_file, path)
        if raw_text is None:
            problem = f"Backup status file missing: {path}"
        else:
            data = json.loads(raw_text)
            if not isinstance(data, dict):
                problem = "Backup status JSON is malformed"
            elif data.get("ok") is not True:
                errs = data.get("errors") or []
                detail = "; ".join(str(e) for e in errs[:3]) if isinstance(errs, list) and errs else "ok != true"
                problem = f"Last backup reported failure ({detail})"
            else:
                raw_ts = str(data.get("timestamp") or "").strip()
                if not raw_ts:
                    problem = "Backup status missing timestamp"
                else:
                    dt = datetime.fromisoformat(raw_ts)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=UTC)
                    age_hours = max(0.0, (now_ts - dt.timestamp()) / 3600.0)
                    if age_hours > BACKUP_MAX_AGE_HOURS:
                        problem = f"Last successful backup is {age_hours:.1f}h old (limit {BACKUP_MAX_AGE_HOURS:.0f}h)"
    except Exception as exc:  # noqa: BLE001
        problem = f"Could not read backup status: {exc}"

    alerted = False
    recovered = False
    if problem:
        last = state.backup_alerted_at
        if last is None or (now_ts - last) >= DISK_REALERT_SECONDS:
            state.backup_alerted_at = now_ts
            alerted = True
            await _send_discord_watchdog_alert(
                state,
                "Watchdog backup alert",
                title="Nightly backup health alert",
                description=problem,
                fields=[
                    {"name": "Status File", "value": str(path), "inline": False},
                ],
                severity="problem",
            )
    elif state.backup_alerted_at is not None:
        state.backup_alerted_at = None
        recovered = True
        await _send_discord_watchdog_alert(
            state,
            "Watchdog backup recovery alert",
            title="Nightly backup recovered",
            description=f"Latest backup succeeded ({age_hours:.1f}h ago)." if age_hours is not None else "Latest backup succeeded.",
            fields=[],
            severity="ok",
        )

    return {"ok": problem is None, "problem": problem, "age_hours": age_hours, "alerted": alerted, "recovered": recovered}


def _classify_history_issue(row: dict[str, Any]) -> str | None:
    """Return 'cap' if stream was bandwidth/resolution capped, 'subtitle_burn' if burning SRT, else None."""
    if not isinstance(row, dict):
        return None
    qp = str(row.get("quality_profile") or "").strip().lower()
    v_dec = str(row.get("video_decision") or "").strip().lower()
    s_dec = str(row.get("subtitle_decision") or "").strip().lower()
    s_codec = str(row.get("subtitle_codec") or row.get("stream_subtitle_codec") or "").strip().lower()
    t_dec = str(row.get("transcode_decision") or "").strip().lower()

    if qp and qp != "original" and (
        any(tok in qp for tok in ("2 mbps", "4 mbps", "720p", "480p", "320p", "sd"))
        or v_dec == "transcode"
        or t_dec == "transcode"
    ):
        return "cap"
    if s_dec == "burn" and s_codec in {"srt", "subrip", "vtt", "webvtt", ""}:
        return "subtitle_burn"
    return None


async def check_quality_coach_once(
    *,
    now_utc: datetime | None = None,
) -> int:
    """Daily check: send a one-time Greek Web Push (30d cooldown) to users repeatedly hitting 720p caps or SRT burn-in."""
    if not tautulli.is_available():
        reason = tautulli.unavailable_reason()
        if reason and reason != "not_configured":
            log.debug("Quality coach pass skipped (%s)", reason)
        return 0
    now = now_utc or utcnow()
    cooldown_cutoff = now - timedelta(days=QUALITY_COACH_COOLDOWN_DAYS)
    history_cutoff_ts = (now - timedelta(days=30)).timestamp()

    def _load_coach_candidates(
        session: Session,
    ) -> tuple[list[tuple[int, str, str]], set[int], dict[str, str]]:
        user_rows = session.exec(
            select(User.id, User.username, User.tautulli_user_id).where(
                User.tautulli_user_id != None
            )
        ).all()
        candidates = [
            (uid, uname, str(tid))
            for uid, uname, tid in user_rows
            if uid is not None and tid
        ]
        if not candidates:
            return [], set(), {}

        candidate_ids = [uid for uid, _, _ in candidates]
        sub_ids = set(
            session.exec(
                select(PushSubscription.user_id)
                .where(col(PushSubscription.user_id).in_(candidate_ids))
                .distinct()
            ).all()
        )
        if not sub_ids:
            return candidates, set(), {}

        kv_keys = [f"quality_coach:{uid}" for uid in sub_ids]
        cooldown_rows = session.exec(
            select(WatchdogStateEntry.key, WatchdogStateEntry.value).where(
                col(WatchdogStateEntry.key).in_(kv_keys)
            )
        ).all()
        return candidates, sub_ids, {key: value for key, value in cooldown_rows}

    candidate_users, subscribed_ids, cooldown_by_key = await run_db(
        _load_coach_candidates, session_factory=lambda: Session(engine)
    )
    if not candidate_users or not subscribed_ids:
        return 0

    eligible: list[tuple[int, str, str, str]] = []
    for uid, uname, tid in candidate_users:
        if uid not in subscribed_ids:
            continue
        kv_key = f"quality_coach:{uid}"
        last_raw = cooldown_by_key.get(kv_key)
        if last_raw:
            try:
                last_dt = datetime.fromisoformat(last_raw)
                if last_dt.tzinfo is None:
                    last_dt = last_dt.replace(tzinfo=UTC)
                if last_dt >= cooldown_cutoff:
                    continue
            except ValueError:
                pass
        eligible.append((uid, uname, tid, kv_key))

    if not eligible:
        return 0

    async def _check_user(entry: tuple[int, str, str, str]) -> str | None:
        uid, _uname, tid, kv_key = entry
        history = await tautulli.get_user_history(tid, length=20)

        cap_count = 0
        sub_count = 0
        for row in history or []:
            if not isinstance(row, dict):
                continue
            started = row.get("started") or row.get("date")
            try:
                if started and float(started) < history_cutoff_ts:
                    continue
            except (TypeError, ValueError):
                pass
            issue = _classify_history_issue(row)
            if issue == "cap":
                cap_count += 1
            elif issue == "subtitle_burn":
                sub_count += 1

        if cap_count >= QUALITY_COACH_MIN_PLAYS or sub_count >= QUALITY_COACH_MIN_PLAYS:
            reason = "cap" if cap_count >= sub_count else "subtitle_burn"
            delivered = await push.notify_user_quality_coach(uid, reason=reason)
            if delivered > 0:
                return kv_key
        return None

    outcome = await run_bounded_batch(
        eligible,
        _check_user,
        concurrency=HOUSEKEEPING_CONCURRENCY,
    )
    if outcome.aborted:
        log.debug(
            "Quality coach pass aborted (%s), skipped=%d",
            outcome.aborted_by,
            outcome.skipped_count,
        )
    for err_entry in outcome.errors:
        log.debug(
            "Quality coach user task failed for %s: %s",
            err_entry.item[1],
            err_entry.error,
        )
    notified_keys = [val for val in outcome.values if isinstance(val, str)]

    if notified_keys:
        await asyncio.to_thread(_set_kv_many, {key: now.isoformat() for key in notified_keys})
    return len(notified_keys)


async def ensure_arr_searchable_tags_once(state: WatchdogState | None = None) -> dict[str, int]:
    """Ensure monitored or missing-file Arr items carry an anime/non-anime tag."""
    counts = {"radarr": 0, "sonarr": 0}
    configured_clients = [
        (name, client)
        for name, client in (("radarr", radarr), ("sonarr", sonarr))
        if client.configured and not is_service_in_maintenance(name)
    ]
    if not configured_clients:
        return counts

    tracker = state.outages if state is not None else _arr_tag_outages

    async def _sync_one(name: str, client: Any) -> tuple[str, int]:
        key = f"arr_searchable_tags:{name}"
        with _suppress_service_outage(
            tracker,
            key,
            "Searchable tag sync",
            target=name,
        ):
            updated = await client.ensure_library_searchable_tags()
            if getattr(updated, "had_errors", False):
                tracker.record_failure(
                    key,
                    log,
                    "Searchable tag sync partially failed for %s (%d item error(s)): %s",
                    name,
                    getattr(updated, "error_count", 1),
                    getattr(updated, "first_error", "unknown error"),
                    repeat_message="Searchable tag sync still partially failing for %s (%d item error(s)): %s",
                )
            else:
                tracker.record_recovery(
                    key,
                    log,
                    "Searchable tag sync recovered for %s",
                    name,
                )
            return name, int(updated)
        return name, 0

    results = await asyncio.gather(
        *(_sync_one(name, client) for name, client in configured_clients)
    )
    for name, count in results:
        counts[name] = count
    return counts


async def throttle_loop() -> None:
    """Dedicated 60s background loop for Plex-aware qBit throttling and VPN LUID rebinding."""
    state = WatchdogState()

    async def _tick() -> None:
        results = await asyncio.gather(
            sync_plex_qbit_throttle(state),
            sync_qbit_vpn_interface(state),
            return_exceptions=True,
        )
        for label, res in zip(("throttle", "vpn"), results, strict=True):
            if isinstance(res, Exception):
                log.warning("Throttle/VPN %s step failed: %s", label, res)

    await run_forever(
        "watchdog_throttle",
        _tick,
        interval=THROTTLE_POLL_SECONDS,
        timeout=max(30.0, float(THROTTLE_POLL_SECONDS) * 2.0),
        health=task_health,
        initial_delay=THROTTLE_INITIAL_DELAY_SECONDS,
    )


async def housekeeping_loop() -> None:
    """Background housekeeping loop: 5m health/disk/backup alerts, 1h Arr tag sync & pruning, 24h quality coach."""
    state = WatchdogState()
    await asyncio.to_thread(load_persisted_state, state)
    task_health.register(
        "watchdog_housekeeping",
        interval_s=WATCHDOG_INTERVAL_SECONDS,
        timeout_s=max(60.0, float(WATCHDOG_INTERVAL_SECONDS)),
    )
    boot = time.monotonic()
    next_health_at = boot + HEALTH_INITIAL_DELAY_SECONDS
    next_tag_sync_at = boot + ARR_TAG_SYNC_INITIAL_DELAY_SECONDS
    next_coach_at = boot + QUALITY_COACH_INITIAL_DELAY_SECONDS
    failures = 0

    while True:
        next_due = min(next_health_at, next_tag_sync_at, next_coach_at)
        delay = max(0.0, next_due - time.monotonic())
        if delay > 0:
            await asyncio.sleep(delay)

        now = time.monotonic()
        if now >= next_health_at:
            step_errors: list[str] = []
            try:
                async with asyncio.timeout(max(60.0, float(WATCHDOG_INTERVAL_SECONDS))):
                    try:
                        await watchdog_check_once(state)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        sanitized = sanitize_error_message(exc)
                        step_errors.append(f"health: {sanitized}")
                        log.warning("Watchdog health pass failed: %s", sanitized)

                    try:
                        await check_backup_freshness(state)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        sanitized = sanitize_error_message(exc)
                        step_errors.append(f"backup: {sanitized}")
                        log.warning("Watchdog backup freshness pass failed: %s", sanitized)

                    try:
                        await asyncio.to_thread(save_persisted_state, state)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        sanitized = sanitize_error_message(exc)
                        step_errors.append(f"persist: {sanitized}")
                        log.warning("Watchdog state persistence failed: %s", sanitized)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                sanitized = sanitize_error_message(exc)
                step_errors.append(sanitized)
                log.warning("Watchdog health/backup pass failed: %s", sanitized)

            if step_errors:
                failures += 1
                task_health.failed("watchdog_housekeeping", failures, "; ".join(step_errors))
            else:
                failures = 0
                task_health.ok("watchdog_housekeeping")
            next_health_at = time.monotonic() + WATCHDOG_INTERVAL_SECONDS

        now = time.monotonic()
        if now >= next_tag_sync_at:
            try:
                if radarr.configured or sonarr.configured:
                    await ensure_arr_searchable_tags_once()
                try:
                    await asyncio.to_thread(prune_old_rate_limit_events, days=7)
                except Exception as exc:  # noqa: BLE001
                    log.warning("RateLimitEvent pruning failed: %s", exc)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("Watchdog Arr tag sync pass failed: %s", exc)
            next_tag_sync_at = time.monotonic() + ARR_TAG_SYNC_INTERVAL_SECONDS

        now = time.monotonic()
        if now >= next_coach_at:
            try:
                await check_quality_coach_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("Quality coach pass failed: %s", exc)
            next_coach_at = time.monotonic() + QUALITY_COACH_INTERVAL_SECONDS
