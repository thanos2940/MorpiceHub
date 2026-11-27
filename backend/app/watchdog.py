"""Lightweight background service & disk watchdog posting alerts to Discord and Web Push."""

from __future__ import annotations

import asyncio
import logging
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from sqlmodel import Session, select

from app import push
from app.config import settings
from app.db import engine
from app.integrations.arr import radarr, sonarr
from app.integrations.base import get_http_client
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
from app.models import RequestAudit, Role, User

log = logging.getLogger(__name__)

WATCHDOG_INTERVAL_SECONDS = 300
ARR_TAG_SYNC_INTERVAL_SECONDS = 3600
STRIKES_BEFORE_ALERT = 2
DISK_REALERT_SECONDS = 24 * 3600
LEAVING_SOON_ALERT_DAYS = 7

_DISK_THRESHOLDS_GB: tuple[tuple[str, float, float], ...] = (
    ("C:\\", 10.0, 12.0),
    ("F:\\", 50.0, 60.0),
)

_LOCAL_HTTP_SERVICES: tuple[tuple[str, str], ...] = (
    ("bazarr", "http://127.0.0.1:6767/bazarr/"),
    ("agregarr", "http://127.0.0.1:7171/api/v1/status"),
)


def parse_disk_thresholds(raw: str | None) -> tuple[tuple[str, float, float], ...]:
    """Parse `path:warn_gb:recover_gb,...` (supports Windows drive letters like `C:\\:10:12`)."""
    if not raw or not raw.strip():
        return _DISK_THRESHOLDS_GB
    parsed: list[tuple[str, float, float]] = []
    for entry in raw.split(","):
        item = entry.strip()
        if not item:
            continue
        parts = item.rsplit(":", 2)
        if len(parts) != 3:
            continue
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
    return tuple(parsed) if parsed else _DISK_THRESHOLDS_GB


def get_disk_thresholds() -> tuple[tuple[str, float, float], ...]:
    return parse_disk_thresholds(getattr(settings, "watchdog_disk_thresholds", None))


@dataclass
class WatchdogState:
    failures: dict[str, int] = field(default_factory=dict)
    alerted_down: set[str] = field(default_factory=set)
    disk_alerted_at: dict[str, float] = field(default_factory=dict)
    notified_admin_stuck: set[str] = field(default_factory=set)
    notified_admin_approvals: set[str] = field(default_factory=set)
    notified_user_stuck: set[str] = field(default_factory=set)
    notified_user_leaving: set[str] = field(default_factory=set)


async def _ping_http(url: str) -> bool:
    try:
        client = await get_http_client()
        resp = await client.get(url, timeout=5.0)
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
        name: client.ping() for name, client in clients.items() if client.configured
    }
    for name, url in _LOCAL_HTTP_SERVICES:
        probes[name] = _ping_http(url)

    names = list(probes.keys())
    results = await asyncio.gather(*(probes[n] for n in names), return_exceptions=True)
    return {
        name: (res is True)
        for name, res in zip(names, results, strict=True)
    }


def _default_disk_usage(path: str) -> tuple[int, int, int] | None:
    if not Path(path).exists():
        return None
    usage = shutil.disk_usage(path)
    return (usage.total, usage.used, usage.free)


def _norm_title(title: str | None) -> str:
    cleaned = re.sub(r"[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]", "", title or "")
    return re.sub(r"[^\w\s]", " ", cleaned.lower()).strip()


async def _check_stuck_downloads_notifications(state: WatchdogState) -> int:
    if not (radarr.configured or sonarr.configured or qbittorrent.configured):
        return 0
    sent = 0
    try:
        admin_user = User(
            id=0,
            plex_uuid="watchdog-admin",
            plex_user_id="0",
            username="watchdog",
            role=Role.ADMIN,
        )
        telemetry = await get_filtered_download_telemetry(admin_user, include_tags=True)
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

        state.notified_admin_stuck &= active_admin_stuck
        if newly_admin_stuck:
            for dl in newly_admin_stuck:
                ident = str(dl.get("hash") or dl.get("title") or dl.get("name") or "unknown")
                state.notified_admin_stuck.add(f"{ident}:{dl.get('stuck_reason') or 'unknown'}")
            titles = ", ".join(str(d.get("title") or d.get("name") or "?") for d in newly_admin_stuck[:3])
            suffix = f" (+{len(newly_admin_stuck) - 3})" if len(newly_admin_stuck) > 3 else ""
            sent += await push.notify_admins(
                title=f"Stuck download(s) need attention ({len(newly_admin_stuck)})",
                body=f"{titles}{suffix}",
                url="/admin",
                tag="admin-stuck-downloads",
            )
            if discord.configured:
                try:
                    await discord.send_watchdog_alert(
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
                except Exception as exc:  # noqa: BLE001
                    log.warning("Watchdog stuck download Discord alert failed: %s", exc)

        if not stuck_downloads:
            state.notified_user_stuck.clear()
            return sent

        with Session(engine) as session:
            regular_users = session.exec(select(User).where(User.role != Role.ADMIN)).all()
        active_user_stuck: set[str] = set()
        for u in regular_users:
            if u.id is None:
                continue
            for dl in stuck_downloads:
                try:
                    can_see = await user_can_see_media_download(
                        u,
                        dl.get("media_type"),
                        dl.get("_tags"),
                    )
                except Exception as exc:  # noqa: BLE001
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
                    sent += await push.notify_user_stuck_download(
                        u.id,
                        str(dl.get("title") or dl.get("name") or "Download"),
                        reason,
                    )
        state.notified_user_stuck &= active_user_stuck
    except Exception as exc:  # noqa: BLE001
        log.warning("Watchdog stuck download notification pass failed: %s", exc)
    return sent


async def _check_pending_approvals_notifications(state: WatchdogState) -> int:
    if not pulsarr.configured:
        return 0
    sent = 0
    try:
        approvals = await pulsarr.get_all_pending_approvals()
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
                title=f"Pending approval(s) ({len(newly_pending)})",
                body=f"{titles}{suffix}",
                url="/admin",
                tag="admin-pulsarr-approvals",
            )
            if discord.configured:
                try:
                    await discord.send_watchdog_alert(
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
                except Exception as exc:  # noqa: BLE001
                    log.warning("Watchdog approval Discord alert failed: %s", exc)
    except Exception as exc:  # noqa: BLE001
        log.warning("Watchdog approval notification pass failed: %s", exc)
    return sent


async def _check_leaving_soon_notifications(state: WatchdogState) -> int:
    if not maintainerr.configured:
        return 0
    sent = 0
    try:
        leaving = await maintainerr.get_leaving_soon()
        expiring = [
            it
            for it in (leaving or [])
            if it.get("days_left") is not None and int(it["days_left"]) <= LEAVING_SOON_ALERT_DAYS
        ]
        if not expiring:
            state.notified_user_leaving.clear()
            return 0

        with Session(engine) as session:
            all_users = session.exec(select(User)).all()
            audits = session.exec(
                select(RequestAudit).where(RequestAudit.result != "cancelled")
            ).all()

        titles_by_user: dict[int, set[str]] = {}
        for audit in audits:
            if audit.user_id is not None and audit.title:
                titles_by_user.setdefault(audit.user_id, set()).add(_norm_title(audit.title))

        active_leaving: set[str] = set()
        for u in all_users:
            if u.id is None:
                continue
            user_titles = set(titles_by_user.get(u.id, set()))
            if pulsarr.configured and u.pulsarr_user_id:
                try:
                    wl = await pulsarr.get_user_watchlist(u.pulsarr_user_id)
                    for w in wl or []:
                        wt = w.get("title") or w.get("contentTitle")
                        if wt:
                            user_titles.add(_norm_title(str(wt)))
                except Exception:  # noqa: BLE001
                    pass
            if not user_titles:
                continue

            for item in expiring:
                item_title = str(item.get("title") or "").strip()
                norm = _norm_title(item_title)
                if not norm or norm not in user_titles:
                    continue
                ms_id = str(item.get("media_server_id") or norm)
                lkey = f"{u.id}:{ms_id}"
                active_leaving.add(lkey)
                if lkey not in state.notified_user_leaving:
                    state.notified_user_leaving.add(lkey)
                    sent += await push.notify_user_leaving_soon(
                        u.id, item_title, int(item["days_left"])
                    )

        state.notified_user_leaving &= active_leaving
    except Exception as exc:  # noqa: BLE001
        log.warning("Watchdog leaving-soon notification pass failed: %s", exc)
    return sent


async def watchdog_check_once(
    state: WatchdogState,
    *,
    service_prober: Callable[[], Any] = _probe_services,
    disk_reader: Callable[[str], tuple[int, int, int] | None] = _default_disk_usage,
    now: float | None = None,
) -> dict[str, Any]:
    """Run one health + disk + proactive alert check pass."""
    ts = time.monotonic() if now is None else now
    statuses: dict[str, bool] = await service_prober()

    newly_down: list[str] = []
    recovered: list[str] = []

    for name, ok in statuses.items():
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

    for drive, warn_gb, recover_gb in get_disk_thresholds():
        usage = disk_reader(drive)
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

    if discord.configured:
        if newly_down:
            try:
                await discord.send_watchdog_alert(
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
            except Exception as exc:  # noqa: BLE001
                log.warning("Watchdog down alert failed: %s", exc)

        if recovered:
            try:
                await discord.send_watchdog_alert(
                    title=f"Service(s) recovered: {', '.join(recovered)}",
                    description="Responding normally again.",
                    fields=[
                        {"name": s.capitalize(), "value": "Online", "inline": True}
                        for s in recovered
                    ],
                    severity="ok",
                )
            except Exception as exc:  # noqa: BLE001
                log.warning("Watchdog recovery alert failed: %s", exc)

        if low_disks:
            try:
                await discord.send_watchdog_alert(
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
            except Exception as exc:  # noqa: BLE001
                log.warning("Watchdog disk alert failed: %s", exc)

        if recovered_disks:
            try:
                await discord.send_watchdog_alert(
                    title="Disk space recovered",
                    description="Free space is back above threshold.",
                    fields=[
                        {"name": f"Drive {drv}", "value": f"{fgb:.2f} GB free", "inline": True}
                        for drv, fgb in recovered_disks
                    ],
                    severity="ok",
                )
            except Exception as exc:  # noqa: BLE001
                log.warning("Watchdog disk recovery alert failed: %s", exc)

    stuck_sent = await _check_stuck_downloads_notifications(state)
    approvals_sent = await _check_pending_approvals_notifications(state)
    leaving_sent = await _check_leaving_soon_notifications(state)

    return {
        "newly_down": newly_down,
        "recovered": recovered,
        "low_disks": low_disks,
        "recovered_disks": recovered_disks,
        "proactive_pushes": stuck_sent + approvals_sent + leaving_sent,
    }


async def ensure_arr_searchable_tags_once() -> dict[str, int]:
    """Ensure monitored or missing-file Arr items carry an anime/non-anime tag."""
    counts = {"radarr": 0, "sonarr": 0}
    for name, client in (("radarr", radarr), ("sonarr", sonarr)):
        if not client.configured:
            continue
        try:
            counts[name] = await client.ensure_library_searchable_tags()
        except Exception as exc:  # noqa: BLE001 - periodic housekeeping must not crash loop
            log.warning("Searchable tag sync failed for %s: %s", name, exc)
    return counts


async def watchdog_loop() -> None:
    """Poll service health, disk space, and proactive alerts every 5 minutes."""
    state = WatchdogState()
    last_tag_sync_at: float | None = None
    await asyncio.sleep(45)
    while True:
        try:
            await watchdog_check_once(state)
            now = time.monotonic()
            if (radarr.configured or sonarr.configured) and (
                last_tag_sync_at is None or (now - last_tag_sync_at) >= ARR_TAG_SYNC_INTERVAL_SECONDS
            ):
                await ensure_arr_searchable_tags_once()
                last_tag_sync_at = now
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("Watchdog check iteration failed: %s", exc)
        await asyncio.sleep(WATCHDOG_INTERVAL_SECONDS)
