"""Single background live-state collector swapping immutable snapshots.

Polls qBittorrent (using `/api/v2/sync/maindata?rid=` incremental deltas with
automatic full-list fallback), Radarr/Sonarr queues, and Arr tags in one
supervised background task so `GET /api/requests/me?scope=live` and
`GET /api/pulse` serve immediately with zero upstream calls.

Invariants:
- Snapshots are immutable `(value, as_of, error)` records swapped atomically.
- A failed refresh NEVER wipes `value` to an empty tuple; it preserves the last
  known value and `as_of` while recording `error`.
- Active cadence when a viewer is active (within 60s of `note_viewer_activity`):
  torrents 5s, queues 15s, tags 10m. Idle floor: 60s.
- User filtering always happens at read time so members never see each other's
  downloads or queue entries.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Generic, TypeVar

from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    is_service_in_maintenance,
    scoped_deadline,
)
from app.integrations.downloads import _is_active_download
from app.integrations.qbittorrent import qbittorrent
from app.supervisor import run_forever, task_health

log = logging.getLogger(__name__)

T = TypeVar("T")

ACTIVE_VIEWER_WINDOW_S = 60.0
TORRENT_ACTIVE_INTERVAL_S = 5.0
QUEUE_ACTIVE_INTERVAL_S = 15.0
TAG_ACTIVE_INTERVAL_S = 600.0
IDLE_FLOOR_INTERVAL_S = 60.0
COLLECTOR_TICK_INTERVAL_S = 5.0
COLLECTOR_TICK_TIMEOUT_S = 25.0


@dataclass(frozen=True, slots=True)
class SourceSnapshot(Generic[T]):
    """Immutable snapshot of one upstream source."""

    value: T
    as_of: float | None = None
    error: str | None = None
    maintenance: bool = False
    initialized: bool = False


@dataclass(frozen=True, slots=True)
class LiveStateSnapshot:
    """Atomic point-in-time view of all live download & queue sources."""

    torrents: SourceSnapshot[tuple[dict[str, Any], ...]]
    radarr_queue: SourceSnapshot[tuple[dict[str, Any], ...]]
    sonarr_queue: SourceSnapshot[tuple[dict[str, Any], ...]]
    radarr_tags: SourceSnapshot[tuple[dict[str, Any], ...]]
    sonarr_tags: SourceSnapshot[tuple[dict[str, Any], ...]]


def _empty_snapshot() -> LiveStateSnapshot:
    return LiveStateSnapshot(
        torrents=SourceSnapshot(value=()),
        radarr_queue=SourceSnapshot(value=()),
        sonarr_queue=SourceSnapshot(value=()),
        radarr_tags=SourceSnapshot(value=()),
        sonarr_tags=SourceSnapshot(value=()),
    )


def _match_user_tag_ids(tags: tuple[dict[str, Any], ...], username: str) -> set[int]:
    """Derive matching Arr tag IDs for `username` from a cached tag list."""
    uname = (username or "").strip().lower()
    if not uname:
        return set()
    matched: set[int] = set()
    for tag in tags:
        if not isinstance(tag, dict):
            continue
        label = str(tag.get("label") or "").strip().lower()
        tid = tag.get("id")
        if tid is None:
            continue
        if label == uname or label == f"user-{uname}" or label == f"plex-{uname}" or label.endswith(f"-{uname}"):
            try:
                matched.add(int(tid))
            except (TypeError, ValueError):
                continue
    return matched


class LiveStateCollector:
    """Single background collector for qBittorrent torrents, Arr queues, and Arr tags."""

    def __init__(self) -> None:
        self._snapshot: LiveStateSnapshot = _empty_snapshot()
        self._last_viewer_mono: float = 0.0
        self._last_torrent_mono: float = 0.0
        self._last_queue_mono: float = 0.0
        self._last_tag_mono: float = 0.0
        self._qbit_rid: int = 0
        self._qbit_raw_by_hash: dict[str, dict[str, Any]] = {}
        self._warm: bool = False
        self._lock: asyncio.Lock | None = None
        self._lock_loop: asyncio.AbstractEventLoop | None = None

    def _get_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._lock is None or self._lock_loop is not loop:
            self._lock = asyncio.Lock()
            self._lock_loop = loop
        return self._lock

    def note_viewer_activity(self) -> None:
        """Record that an authenticated client recently polled live state."""
        self._last_viewer_mono = time.monotonic()

    def has_active_viewer(self, *, now: float | None = None) -> bool:
        current = time.monotonic() if now is None else now
        return self._last_viewer_mono > 0.0 and (current - self._last_viewer_mono) <= ACTIVE_VIEWER_WINDOW_S

    def snapshot(self) -> LiveStateSnapshot:
        """Return the current immutable live snapshot without any I/O."""
        return self._snapshot

    def is_warm(self) -> bool:
        """Return True once the collector has completed at least one refresh cycle."""
        return self._warm

    def set_snapshot_for_test(self, snap: LiveStateSnapshot, *, warm: bool = True) -> None:
        """Replace snapshot directly in unit tests."""
        self._snapshot = snap
        self._warm = warm

    def reset(self) -> None:
        """Reset collector state (used by unit tests)."""
        self._snapshot = _empty_snapshot()
        self._last_viewer_mono = 0.0
        self._last_torrent_mono = 0.0
        self._last_queue_mono = 0.0
        self._last_tag_mono = 0.0
        self._qbit_rid = 0
        self._qbit_raw_by_hash.clear()
        self._warm = False
        self._lock = None
        self._lock_loop = None

    async def _fetch_torrents_delta_or_full(self) -> tuple[dict[str, Any], ...]:
        """Fetch torrents via qBittorrent `sync/maindata?rid=` with fallback to full list."""
        try:
            payload = await qbittorrent.request_qb(
                "GET",
                "/api/v2/sync/maindata",
                params={"rid": self._qbit_rid},
            )
            if isinstance(payload, dict) and ("torrents" in payload or "full_update" in payload):
                new_rid = int(payload.get("rid") or 0)
                if payload.get("full_update"):
                    self._qbit_raw_by_hash.clear()
                torrents_patch = payload.get("torrents") or {}
                if isinstance(torrents_patch, dict):
                    for t_hash, fields in torrents_patch.items():
                        if not isinstance(fields, dict):
                            continue
                        key = str(t_hash).strip().lower()
                        existing = self._qbit_raw_by_hash.get(key)
                        if existing is None:
                            merged = {"hash": key, **fields}
                        else:
                            merged = {**existing, **fields, "hash": key}
                        self._qbit_raw_by_hash[key] = merged
                for removed in payload.get("torrents_removed") or []:
                    self._qbit_raw_by_hash.pop(str(removed).strip().lower(), None)
                self._qbit_rid = new_rid
                parsed = [
                    qbittorrent._parse_torrent(raw)
                    for raw in self._qbit_raw_by_hash.values()
                ]
                return tuple(parsed)
        except (ServiceMaintenanceError, CircuitBreakerOpenError):
            raise
        except Exception as exc:  # noqa: BLE001
            log.debug("qBittorrent sync/maindata fallback to full list: %s", exc)
            self._qbit_rid = 0
            self._qbit_raw_by_hash.clear()

        full = await qbittorrent.get_all_torrents_summary()
        return tuple(dict(t) for t in full if isinstance(t, dict))

    async def _refresh_source(
        self,
        service: str,
        configured: bool,
        previous: SourceSnapshot[tuple[dict[str, Any], ...]],
        fetcher: Any,
    ) -> SourceSnapshot[tuple[dict[str, Any], ...]]:
        if not configured:
            return SourceSnapshot(value=(), as_of=previous.as_of, error=None, maintenance=False, initialized=True)
        if is_service_in_maintenance(service):
            return SourceSnapshot(
                value=previous.value,
                as_of=previous.as_of,
                error=None,
                maintenance=True,
                initialized=True,
            )
        try:
            items = await fetcher()
            return SourceSnapshot(
                value=tuple(items),
                as_of=time.time(),
                error=None,
                maintenance=False,
                initialized=True,
            )
        except ServiceMaintenanceError:
            return SourceSnapshot(
                value=previous.value,
                as_of=previous.as_of,
                error=None,
                maintenance=True,
                initialized=True,
            )
        except (CircuitBreakerOpenError, IntegrationError) as exc:
            # Retain last known value + as_of; never wipe to empty list on error.
            return SourceSnapshot(
                value=previous.value,
                as_of=previous.as_of,
                error=exc.public_message,
                maintenance=False,
                initialized=True,
            )
        except Exception as exc:  # noqa: BLE001
            return SourceSnapshot(
                value=previous.value,
                as_of=previous.as_of,
                error=f"{type(exc).__name__}: {exc}",
                maintenance=False,
                initialized=True,
            )

    async def refresh_once(self, *, force: bool = False) -> LiveStateSnapshot:
        """Refresh any due sources concurrently and swap in a new immutable snapshot."""
        async with self._get_lock():
            now = time.monotonic()
            active = self.has_active_viewer(now=now)
            torrent_iv = TORRENT_ACTIVE_INTERVAL_S if active else IDLE_FLOOR_INTERVAL_S
            queue_iv = QUEUE_ACTIVE_INTERVAL_S if active else IDLE_FLOOR_INTERVAL_S
            tag_iv = TAG_ACTIVE_INTERVAL_S if active else max(IDLE_FLOOR_INTERVAL_S, TAG_ACTIVE_INTERVAL_S)

            due_torrents = force or self._last_torrent_mono == 0.0 or (now - self._last_torrent_mono) >= torrent_iv
            due_queues = force or self._last_queue_mono == 0.0 or (now - self._last_queue_mono) >= queue_iv
            due_tags = force or self._last_tag_mono == 0.0 or (now - self._last_tag_mono) >= tag_iv

            if not (due_torrents or due_queues or due_tags):
                return self._snapshot

            prev = self._snapshot
            coros: dict[str, Any] = {}
            with scoped_deadline(12.0):
                if due_torrents:
                    coros["torrents"] = self._refresh_source(
                        "qbittorrent",
                        qbittorrent.configured,
                        prev.torrents,
                        self._fetch_torrents_delta_or_full,
                    )
                if due_queues:
                    coros["radarr_queue"] = self._refresh_source(
                        "radarr",
                        radarr.configured,
                        prev.radarr_queue,
                        radarr.get_queue,
                    )
                    coros["sonarr_queue"] = self._refresh_source(
                        "sonarr",
                        sonarr.configured,
                        prev.sonarr_queue,
                        sonarr.get_queue,
                    )
                if due_tags:
                    coros["radarr_tags"] = self._refresh_source(
                        "radarr",
                        radarr.configured,
                        prev.radarr_tags,
                        radarr.get_tags,
                    )
                    coros["sonarr_tags"] = self._refresh_source(
                        "sonarr",
                        sonarr.configured,
                        prev.sonarr_tags,
                        sonarr.get_tags,
                    )

                keys = list(coros.keys())
                results = await asyncio.gather(*(coros[k] for k in keys))
                updated = dict(zip(keys, results, strict=True))

            new_snap = LiveStateSnapshot(
                torrents=updated.get("torrents", prev.torrents),
                radarr_queue=updated.get("radarr_queue", prev.radarr_queue),
                sonarr_queue=updated.get("sonarr_queue", prev.sonarr_queue),
                radarr_tags=updated.get("radarr_tags", prev.radarr_tags),
                sonarr_tags=updated.get("sonarr_tags", prev.sonarr_tags),
            )
            self._snapshot = new_snap
            done_mono = time.monotonic()
            if due_torrents:
                self._last_torrent_mono = done_mono
            if due_queues:
                self._last_queue_mono = done_mono
            if due_tags:
                self._last_tag_mono = done_mono
            self._warm = True
            return new_snap

    async def run_loop(self) -> None:
        """Supervised background collector loop."""
        await run_forever(
            "live_state_collector",
            self.refresh_once,
            interval=COLLECTOR_TICK_INTERVAL_S,
            timeout=COLLECTOR_TICK_TIMEOUT_S,
            health=task_health,
            initial_delay=2.0,
        )


live_collector = LiveStateCollector()


async def live_state_loop() -> None:
    """Entrypoint scheduled by FastAPI lifespan."""
    await live_collector.run_loop()


def filter_user_live_state(
    snap: LiveStateSnapshot,
    *,
    username: str,
    is_admin: bool,
) -> tuple[
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    set[int],
    set[int],
    dict[str, str],
    list[str],
]:
    """Filter an immutable LiveStateSnapshot for a specific user with zero upstream calls.

    Returns `(active_downloads, radarr_queue, sonarr_queue, radarr_user_tags,
    sonarr_user_tags, degraded, maintenance)`.
    """
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    for svc, source in (
        ("qbittorrent", snap.torrents),
        ("radarr", snap.radarr_queue),
        ("sonarr", snap.sonarr_queue),
    ):
        if source.maintenance and svc not in maintenance:
            maintenance.append(svc)
        elif source.error:
            degraded[svc] = source.error

    radarr_user_tags = _match_user_tag_ids(snap.radarr_tags.value, username)
    sonarr_user_tags = _match_user_tag_ids(snap.sonarr_tags.value, username)

    radarr_queue: list[dict[str, Any]] = []
    radarr_hashes: set[str] = set()
    for rec in snap.radarr_queue.value:
        movie = rec.get("movie") or {}
        tags = set(movie.get("tags") or [])
        if is_admin or bool(radarr_user_tags & tags):
            radarr_queue.append(rec)
            did = str(rec.get("downloadId") or "").strip().lower()
            if did:
                radarr_hashes.add(did)

    sonarr_queue: list[dict[str, Any]] = []
    sonarr_hashes: set[str] = set()
    for rec in snap.sonarr_queue.value:
        series = rec.get("series") or {}
        tags = set(series.get("tags") or [])
        if is_admin or bool(sonarr_user_tags & tags):
            sonarr_queue.append(rec)
            did = str(rec.get("downloadId") or "").strip().lower()
            if did:
                sonarr_hashes.add(did)

    allowed_hashes = radarr_hashes | sonarr_hashes
    active_downloads: list[dict[str, Any]] = []
    for torrent in snap.torrents.value:
        if not _is_active_download(torrent):
            continue
        t_hash = str(torrent.get("hash") or "").strip().lower()
        if is_admin or (t_hash and t_hash in allowed_hashes):
            active_downloads.append(dict(torrent))

    return (
        active_downloads,
        radarr_queue,
        sonarr_queue,
        radarr_user_tags,
        sonarr_user_tags,
        degraded,
        maintenance,
    )
