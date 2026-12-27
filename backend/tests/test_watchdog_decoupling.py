"""Tests for decoupled 60s throttle/VPN loop and parallelized housekeeping waterfalls."""

from __future__ import annotations

import asyncio
import inspect
import itertools
import logging
import time
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event
from sqlmodel import Session

from app import main, push, watchdog
from app.db import engine
from app.integrations import arr as arr_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.discord import discord
from app.integrations.downloads import user_can_see_media_download
from app.integrations.maintainerr import maintainerr
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, RequestAudit, Role, User, WatchdogStateEntry, utcnow
from app.resilience import OutageTracker


@pytest.mark.asyncio
async def test_slow_housekeeping_does_not_delay_throttle_loop_ticks(monkeypatch: pytest.MonkeyPatch):
    """Acceptance criterion 1: slow 5m/1h housekeeping must never stall the 60s throttle/VPN loop."""
    monkeypatch.setattr(watchdog, "THROTTLE_INITIAL_DELAY_SECONDS", 0.0)
    monkeypatch.setattr(watchdog, "THROTTLE_POLL_SECONDS", 0.04)
    monkeypatch.setattr(watchdog, "HEALTH_INITIAL_DELAY_SECONDS", 0.0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INITIAL_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INITIAL_DELAY_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "WATCHDOG_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "load_persisted_state", lambda _s: None)
    monkeypatch.setattr(watchdog, "save_persisted_state", lambda _s: None)
    monkeypatch.setattr(watchdog, "prune_old_rate_limit_events", lambda days=7: 0)

    throttle_ticks: list[float] = []
    vpn_ticks: list[float] = []
    housekeeping_started = asyncio.Event()
    housekeeping_release = asyncio.Event()

    async def fake_throttle(state: watchdog.WatchdogState):
        throttle_ticks.append(time.monotonic())
        # Verify throttle loop owns its own WatchdogState across ticks
        state.qbit_alt_speed_active = True
        return {"skipped": False, "changed": False}

    async def fake_vpn(_state: watchdog.WatchdogState | None = None):
        vpn_ticks.append(time.monotonic())
        return {"skipped": False, "rebound": False}

    async def slow_health(_state: watchdog.WatchdogState):
        housekeeping_started.set()
        await housekeeping_release.wait()
        return {}

    async def fake_backup(_state: watchdog.WatchdogState):
        return {"ok": True}

    monkeypatch.setattr(watchdog, "sync_plex_qbit_throttle", fake_throttle)
    monkeypatch.setattr(watchdog, "sync_qbit_vpn_interface", fake_vpn)
    monkeypatch.setattr(watchdog, "watchdog_check_once", slow_health)
    monkeypatch.setattr(watchdog, "check_backup_freshness", fake_backup)

    throttle_task = asyncio.create_task(watchdog.throttle_loop())
    housekeeping_task = asyncio.create_task(watchdog.housekeeping_loop())
    try:
        await asyncio.wait_for(housekeeping_started.wait(), timeout=1.0)
        # While housekeeping is completely blocked, throttle loop should tick >= 4 times on schedule.
        await asyncio.sleep(0.22)
        assert len(throttle_ticks) >= 4
        assert len(vpn_ticks) >= 4
        intervals = [b - a for a, b in itertools.pairwise(throttle_ticks)]
        assert all(iv < 0.12 for iv in intervals), f"Throttle loop stalled: {intervals}"
    finally:
        housekeeping_release.set()
        throttle_task.cancel()
        housekeeping_task.cancel()
        await asyncio.gather(throttle_task, housekeeping_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_housekeeping_loop_staggers_startup_offsets(monkeypatch: pytest.MonkeyPatch):
    """5m, 1h, and 24h passes start at staggered offsets rather than back-to-back at boot."""
    monkeypatch.setattr(watchdog, "HEALTH_INITIAL_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INITIAL_DELAY_SECONDS", 0.08)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INITIAL_DELAY_SECONDS", 0.15)
    monkeypatch.setattr(watchdog, "WATCHDOG_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "load_persisted_state", lambda _s: None)
    monkeypatch.setattr(watchdog, "save_persisted_state", lambda _s: None)
    monkeypatch.setattr(watchdog, "prune_old_rate_limit_events", lambda days=7: 0)
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "key")

    events: list[tuple[str, float]] = []
    coach_done = asyncio.Event()

    async def fake_health(_state):
        events.append(("health", time.monotonic()))
        return {}

    async def fake_backup(_state):
        return {"ok": True}

    async def fake_tags():
        events.append(("tags", time.monotonic()))
        return {"radarr": 0, "sonarr": 0}

    async def fake_coach():
        events.append(("coach", time.monotonic()))
        coach_done.set()
        return 0

    monkeypatch.setattr(watchdog, "watchdog_check_once", fake_health)
    monkeypatch.setattr(watchdog, "check_backup_freshness", fake_backup)
    monkeypatch.setattr(watchdog, "ensure_arr_searchable_tags_once", fake_tags)
    monkeypatch.setattr(watchdog, "check_quality_coach_once", fake_coach)

    task = asyncio.create_task(watchdog.housekeeping_loop())
    try:
        await asyncio.wait_for(coach_done.wait(), timeout=1.0)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    names = [name for name, _ in events]
    assert names == ["health", "tags", "coach"]
    t_health, t_tags, t_coach = [ts for _, ts in events]
    assert (t_tags - t_health) >= 0.04
    assert (t_coach - t_tags) >= 0.04


@pytest.mark.asyncio
async def test_ensure_library_searchable_tags_clears_cache_once_and_bounds_concurrency(
    monkeypatch: pytest.MonkeyPatch,
):
    """Acceptance criterion 2: single cache clear on updates, zero on no-op, bounded concurrent PUTs."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(arr_mod, "ARR_TAG_SYNC_CONCURRENCY", 3)

    tag_lookup_calls = 0
    cache_clear_calls = 0
    in_flight = 0
    max_in_flight = 0

    async def fake_get_category_tag_ids():
        nonlocal tag_lookup_calls
        tag_lookup_calls += 1
        return {"anime": 1, "non-anime": 2}

    def fake_clear_caches():
        nonlocal cache_clear_calls
        cache_clear_calls += 1

    async def fake_put(_path: str, json: dict):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.04)
            return json
        finally:
            in_flight -= 1

    items = [
        {"id": i, "title": f"Movie {i}", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []}
        for i in range(1, 10)
    ]

    async def fake_library_items():
        return items

    monkeypatch.setattr(radarr, "get_category_tag_ids", fake_get_category_tag_ids)
    monkeypatch.setattr(radarr, "_clear_library_caches", fake_clear_caches)
    monkeypatch.setattr(radarr, "put", fake_put)
    monkeypatch.setattr(radarr, "get_library_items", fake_library_items)

    t0 = time.monotonic()
    updated = await radarr.ensure_library_searchable_tags()
    elapsed = time.monotonic() - t0

    assert updated == 9
    assert tag_lookup_calls == 1
    assert cache_clear_calls == 1
    assert 2 <= max_in_flight <= 3
    # Serial would take >= 9 * 0.04 = 0.36s; with concurrency 3 it takes ~0.12s.
    assert elapsed < 0.28

    # Second run: all items already carry tag 2 -> 0 updates, 0 cache clears.
    cache_clear_calls = 0
    updated_noop = await radarr.ensure_library_searchable_tags()
    assert updated_noop == 0
    assert cache_clear_calls == 0

    # Single-item caller keeps clear_caches=True default for backward compatibility.
    single_item = {"id": 99, "title": "Single", "genres": ["Drama"], "tags": []}
    changed = await radarr.ensure_searchable_tag(single_item, media_type="movie", update_remote=True)
    assert changed is True
    assert cache_clear_calls == 1


@pytest.mark.asyncio
async def test_ensure_arr_searchable_tags_once_runs_concurrently_and_isolates_errors(
    monkeypatch: pytest.MonkeyPatch,
):
    """Acceptance criterion 3: Radarr and Sonarr sync concurrently and isolate failures."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    radarr_started = asyncio.Event()
    sonarr_started = asyncio.Event()
    overlapped = False

    async def fake_radarr_sync() -> int:
        nonlocal overlapped
        radarr_started.set()
        try:
            await asyncio.wait_for(sonarr_started.wait(), timeout=0.5)
            overlapped = True
        except TimeoutError:
            pass
        await asyncio.sleep(0.05)
        return 4

    async def fake_sonarr_sync() -> int:
        sonarr_started.set()
        await asyncio.wait_for(radarr_started.wait(), timeout=0.5)
        await asyncio.sleep(0.05)
        return 7

    monkeypatch.setattr(radarr, "ensure_library_searchable_tags", fake_radarr_sync)
    monkeypatch.setattr(sonarr, "ensure_library_searchable_tags", fake_sonarr_sync)

    t0 = time.monotonic()
    counts = await watchdog.ensure_arr_searchable_tags_once()
    elapsed = time.monotonic() - t0

    assert counts == {"radarr": 4, "sonarr": 7}
    assert overlapped is True
    assert elapsed < 0.095

    # Error isolation: Radarr fails, Sonarr still succeeds.
    async def failing_radarr_sync() -> int:
        raise RuntimeError("radarr down")

    async def ok_sonarr_sync() -> int:
        return 3

    monkeypatch.setattr(radarr, "ensure_library_searchable_tags", failing_radarr_sync)
    monkeypatch.setattr(sonarr, "ensure_library_searchable_tags", ok_sonarr_sync)

    counts_err = await watchdog.ensure_arr_searchable_tags_once()
    assert counts_err == {"radarr": 0, "sonarr": 3}


@pytest.mark.asyncio
async def test_leaving_soon_bounded_concurrency_and_audit_bounds(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Acceptance criterion 4a: leaving-soon bounds RequestAudit reads and runs Pulsarr/push concurrently."""
    users: list[User] = []
    for idx in range(8):
        u = User(
            plex_uuid=f"ls-uuid-{idx}",
            plex_user_id=f"ls-plex-{idx}",
            username=f"viewer_{idx}",
            pulsarr_user_id=f"pul-{idx}",
            role=Role.USER,
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)

    # Cancelled and stale (> lookback) audits must be excluded; recent non-cancelled audit matches.
    old_ts = utcnow() - timedelta(days=watchdog.LEAVING_SOON_AUDIT_LOOKBACK_DAYS + 10)
    db.add(
        RequestAudit(
            user_id=users[0].id,
            media_type="movie",
            title="Dune (2021)",
            result="submitted",
            created_at=utcnow(),
        )
    )
    db.add(
        RequestAudit(
            user_id=users[1].id,
            media_type="movie",
            title="Dune (2021)",
            result="cancelled",
            created_at=utcnow(),
        )
    )
    db.add(
        RequestAudit(
            user_id=users[2].id,
            media_type="movie",
            title="Dune (2021)",
            result="submitted",
            created_at=old_ts,
        )
    )
    db.commit()

    monkeypatch.setattr(maintainerr, "base_url", "http://maint.test:6246")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(watchdog, "HOUSEKEEPING_CONCURRENCY", 4)

    async def fake_leaving():
        return [{"media_server_id": "ms-1", "title": "Dune [2021]", "days_left": 3}]

    in_flight = 0
    max_in_flight = 0

    async def fake_watchlist(pulsarr_uid: str):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.04)
            # Users 3..7 have Dune on their watchlist; users 1 & 2 do not.
            idx = int(pulsarr_uid.split("-")[1])
            return [{"title": "Dune"}] if idx >= 3 else []
        finally:
            in_flight -= 1

    notified_users: list[int] = []

    async def fake_notify_leaving(user_id: int, _title: str, _days: int) -> int:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.02)
            notified_users.append(user_id)
            return 1
        finally:
            in_flight -= 1

    monkeypatch.setattr(maintainerr, "get_leaving_soon", fake_leaving)
    monkeypatch.setattr(pulsarr, "get_user_watchlist", fake_watchlist)
    monkeypatch.setattr(push, "notify_user_leaving_soon", fake_notify_leaving)

    state = watchdog.WatchdogState()
    t0 = time.monotonic()
    sent = await watchdog._check_leaving_soon_notifications(state)
    elapsed = time.monotonic() - t0

    # User 0 (recent audit) + Users 3..7 (watchlist) = 6 users notified; Users 1 (cancelled) & 2 (stale) skipped.
    assert sent == 6
    assert set(notified_users) == {users[0].id, *(users[i].id for i in range(3, 8))}
    assert 2 <= max_in_flight <= 4
    # Serial would be 8*0.04 + 6*0.02 = 0.44s; concurrent with cap 4 should finish well under 0.28s.
    assert elapsed < 0.28

    # Dedup on second pass: 0 new notifications.
    sent_again = await watchdog._check_leaving_soon_notifications(state)
    assert sent_again == 0


@pytest.mark.asyncio
async def test_quality_coach_consolidated_sqlite_and_bounded_concurrency(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Acceptance criterion 4b: quality coach batches SQLite reads/writes and bounds concurrent Tautulli/push calls."""
    now = datetime(2026, 12, 1, 12, 0, 0, tzinfo=UTC)
    recent_ts = int((now - timedelta(days=2)).timestamp())

    users: list[User] = []
    for idx in range(8):
        u = User(
            plex_uuid=f"qc-uuid-{idx}",
            plex_user_id=f"qc-plex-{idx}",
            username=f"qc_user_{idx}",
            tautulli_user_id=f"tau-{idx}",
            role=Role.USER,
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)

    # Users 0..6 have push subscriptions; user 7 has none.
    for idx in range(7):
        db.add(
            PushSubscription(
                user_id=users[idx].id,
                endpoint=f"https://fcm.example.com/qc-{idx}",
                p256dh="B" * 80,
                auth="A" * 20,
            )
        )
    # User 0 is already on cooldown (5 days ago).
    db.add(
        WatchdogStateEntry(
            key=f"quality_coach:{users[0].id}",
            value=(now - timedelta(days=5)).isoformat(),
            updated_at=now,
        )
    )
    db.commit()

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181/tautulli")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")
    monkeypatch.setattr(watchdog, "HOUSEKEEPING_CONCURRENCY", 3)

    session_opens = 0
    real_session_cls = watchdog.Session

    def counting_session(*args, **kwargs):
        nonlocal session_opens
        session_opens += 1
        return real_session_cls(*args, **kwargs)

    monkeypatch.setattr(watchdog, "Session", counting_session)

    in_flight = 0
    max_in_flight = 0
    fetched_tids: list[str] = []

    async def fake_history(tid: str, length: int = 20):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            fetched_tids.append(tid)
            await asyncio.sleep(0.04)
            return [
                {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
                {"started": recent_ts, "quality_profile": "4 Mbps 720p", "video_decision": "transcode"},
                {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
            ]
        finally:
            in_flight -= 1

    notified_ids: list[int] = []

    async def fake_notify(user_id: int, reason: str = "cap") -> int:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.02)
            notified_ids.append(user_id)
            return 1
        finally:
            in_flight -= 1

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(push, "notify_user_quality_coach", fake_notify)

    t0 = time.monotonic()
    sent = await watchdog.check_quality_coach_once(now_utc=now)
    elapsed = time.monotonic() - t0

    # Users 1..6 eligible (user 0 on cooldown, user 7 no subscription) -> 6 sent.
    assert sent == 6
    assert set(notified_ids) == {users[i].id for i in range(1, 7)}
    assert set(fetched_tids) == {f"tau-{i}" for i in range(1, 7)}
    # Consolidated SQLite: 1 read session before loop + 1 batch write session after loop = 2 total (vs 1+2*8+6=23).
    assert session_opens == 2
    assert 2 <= max_in_flight <= 3
    # Serial would be 6*(0.04+0.02) = 0.36s; with concurrency 3 it takes ~0.12s.
    assert elapsed < 0.28

    # Re-running 1 day later sends 0 and opens only 1 read session.
    session_opens = 0
    assert await watchdog.check_quality_coach_once(now_utc=now + timedelta(days=1)) == 0
    assert session_opens == 1


def test_regression_loops_are_decoupled_and_launched_independently():
    """Acceptance criterion 5: regression check ensuring housekeeping is never serialized before 60s throttle sleep."""
    throttle_src = inspect.getsource(watchdog.throttle_loop)
    housekeeping_src = inspect.getsource(watchdog.housekeeping_loop)
    lifespan_src = inspect.getsource(main.lifespan)

    # Throttle loop must run only throttle + VPN checks and sleep THROTTLE_POLL_SECONDS.
    assert "sync_plex_qbit_throttle" in throttle_src
    assert "sync_qbit_vpn_interface" in throttle_src
    assert "THROTTLE_POLL_SECONDS" in throttle_src
    for forbidden in (
        "watchdog_check_once",
        "check_backup_freshness",
        "ensure_arr_searchable_tags_once",
        "check_quality_coach_once",
    ):
        assert forbidden not in throttle_src

    # Housekeeping loop must not serialize housekeeping ahead of THROTTLE_POLL_SECONDS.
    assert "THROTTLE_POLL_SECONDS" not in housekeeping_src
    assert "sync_plex_qbit_throttle" not in housekeeping_src
    assert "sync_qbit_vpn_interface" not in housekeeping_src

    # FastAPI lifespan must launch and cancel both loops independently.
    assert "asyncio.create_task(throttle_loop())" in lifespan_src
    assert "asyncio.create_task(housekeeping_loop())" in lifespan_src
    assert "throttle_task.cancel()" in lifespan_src
    assert "housekeeping_task.cancel()" in lifespan_src


@pytest.mark.asyncio
async def test_arr_get_user_tag_ids_map_single_fetch_edge_cases_and_monkeypatch_fallback(
    monkeypatch: pytest.MonkeyPatch,
):
    """ArrClient.get_user_tag_ids_map fetches tags once, handles edge cases, and preserves monkeypatch fallbacks."""
    get_tags_calls = 0

    async def fake_get_tags():
        nonlocal get_tags_calls
        get_tags_calls += 1
        return [
            {"id": 10, "label": "pulsarr-Nikos"},
            {"id": 11, "label": "PULSARR-nikos"},
            {"id": 20, "label": "pulsarr-user-nikos"},
            {"id": 30, "label": "pulsarr-user-user-alex"},
            {"id": 31, "label": "pulsarr-user-alex"},
            {"id": 0, "label": "pulsarr-zero"},
            {"id": None, "label": "pulsarr-broken"},
            {"id": 99, "label": "   "},
        ]

    monkeypatch.setattr(radarr, "get_tags", fake_get_tags)

    # Empty or blank usernames should not call get_tags at all.
    assert await radarr.get_user_tag_ids_map(["", "   "]) == {}
    assert get_tags_calls == 0

    tag_map = await radarr.get_user_tag_ids_map(
        ["  Nikos ", "NIKOS", "user-alex", "zero", "nobody", "", "  "]
    )
    assert get_tags_calls == 1
    assert tag_map == {
        "nikos": {10, 11, 20},
        "user-alex": {30, 31},
        "zero": {0},
        "nobody": set(),
    }

    # Monkeypatch fallback: get_tag_id_for_user called once per distinct normalized username.
    legacy_calls: list[str] = []

    async def fake_legacy(username: str) -> int | None:
        legacy_calls.append(username)
        return 42 if username == "nikos" else None

    monkeypatch.setattr(radarr, "get_tag_id_for_user", fake_legacy)
    assert await radarr.get_user_tag_ids_map([" Nikos ", "nikos", "other"]) == {
        "nikos": {42},
        "other": set(),
    }
    assert legacy_calls == ["nikos", "other"]
    assert get_tags_calls == 1

    # Monkeypatch fallback: get_user_tag_ids takes precedence and is called once per distinct username.
    direct_calls: list[str] = []

    async def fake_direct(username: str) -> set[int]:
        direct_calls.append(username)
        return {7, 8} if username == "nikos" else set()

    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_direct)
    assert await radarr.get_user_tag_ids_map(["Nikos", "NIKOS", "other"]) == {
        "nikos": {7, 8},
        "other": set(),
    }
    assert direct_calls == ["nikos", "other"]


@pytest.mark.asyncio
async def test_user_can_see_media_download_short_circuits_empty_tags_and_uses_precomputed_sets(
    monkeypatch: pytest.MonkeyPatch,
):
    """Empty item_tags short-circuit without Arr lookups; precomputed tag sets bypass get_user_tag_ids."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    async def fail_if_called(_username: str) -> set[int]:
        raise AssertionError("get_user_tag_ids should not be called")

    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_if_called)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fail_if_called)

    regular = User(id=1, plex_uuid="u1", plex_user_id="1", username="nikos", role=Role.USER)
    admin = User(id=2, plex_uuid="a1", plex_user_id="2", username="admin", role=Role.ADMIN)

    # Admin still sees untagged items.
    assert await user_can_see_media_download(admin, "movie", []) is True
    assert await user_can_see_media_download(admin, None, None) is True

    # Regular user with empty/None tags short-circuits without calling Arr.
    assert await user_can_see_media_download(regular, "movie", None) is False
    assert await user_can_see_media_download(regular, "show", []) is False
    assert await user_can_see_media_download(regular, None, set()) is False

    # Precomputed sets (including empty set()) avoid calling get_user_tag_ids.
    assert (
        await user_can_see_media_download(
            regular, "movie", {5}, radarr_user_tags={5}, sonarr_user_tags=set()
        )
        is True
    )
    assert (
        await user_can_see_media_download(
            regular, "movie", {5}, radarr_user_tags=set(), sonarr_user_tags={5}
        )
        is False
    )
    assert (
        await user_can_see_media_download(
            regular, None, {9}, radarr_user_tags=set(), sonarr_user_tags={9}
        )
        is True
    )


@pytest.mark.asyncio
async def test_stuck_downloads_precomputes_arr_tags_once_and_skips_untagged(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Watchdog calls radarr/sonarr get_tags at most once per pass and skips untagged downloads."""
    users: list[User] = []
    for idx, uname in enumerate(("alice", "bob", "charlie", "  ")):
        u = User(
            plex_uuid=f"sd-uuid-{idx}",
            plex_user_id=f"sd-plex-{idx}",
            username=uname,
            role=Role.USER,
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)
        db.add(
            PushSubscription(
                user_id=u.id,
                endpoint=f"https://fcm.googleapis.com/fcm/send/sd-{u.id}",
                p256dh="pub",
                auth="auth",
            )
        )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    radarr_tag_fetches = 0
    sonarr_tag_fetches = 0

    async def fake_radarr_get_tags():
        nonlocal radarr_tag_fetches
        radarr_tag_fetches += 1
        return [
            {"id": 101, "label": "pulsarr-user-alice"},
            {"id": 102, "label": "pulsarr-bob"},
        ]

    async def fake_sonarr_get_tags():
        nonlocal sonarr_tag_fetches
        sonarr_tag_fetches += 1
        return [
            {"id": 201, "label": "pulsarr-alice"},
            {"id": 202, "label": "pulsarr-user-charlie"},
        ]

    monkeypatch.setattr(radarr, "get_tags", fake_radarr_get_tags)
    monkeypatch.setattr(sonarr, "get_tags", fake_sonarr_get_tags)

    # Guard against regression back to per-pair get_user_tag_ids calls.
    orig_radarr_get_user_tag_ids = arr_mod.ArrClient.get_user_tag_ids
    per_pair_calls = 0

    async def guarded_get_user_tag_ids(self, username: str) -> set[int]:
        nonlocal per_pair_calls
        per_pair_calls += 1
        return await orig_radarr_get_user_tag_ids(self, username)

    monkeypatch.setattr(arr_mod.ArrClient, "get_user_tag_ids", guarded_get_user_tag_ids)

    stuck_items = [
        {"hash": "h1", "title": "Alice Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [101]},
        {"hash": "h2", "title": "Bob Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [102]},
        {"hash": "h3", "title": "Charlie Show", "media_type": "show", "stuck": True, "stuck_reason": "no_space", "_tags": [202]},
        {"hash": "h4", "title": "Unknown Type Sonarr", "media_type": None, "stuck": True, "stuck_reason": "stalled", "_tags": [201]},
        {"hash": "h5", "title": "Untagged Item", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": []},
        {"hash": "h6", "title": "Missing Tags Item", "media_type": None, "stuck": True, "stuck_reason": "stalled"},
    ]

    async def fake_telemetry(_user, *, include_tags: bool = False):
        assert include_tags is True
        return {"downloads": stuck_items}

    notified: list[tuple[int, str, str]] = []

    async def fake_notify_user_stuck(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        notified.append((user_id, title, reason))
        return 1

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_notify_user_stuck)

    state = watchdog.WatchdogState()
    sent = await watchdog._check_stuck_downloads_notifications(state)

    assert sent == 4
    assert radarr_tag_fetches == 1
    assert sonarr_tag_fetches == 1
    assert per_pair_calls == 0
    assert set(notified) == {
        (users[0].id, "Alice Movie", "stalled"),
        (users[0].id, "Unknown Type Sonarr", "stalled"),
        (users[1].id, "Bob Movie", "stalled"),
        (users[2].id, "Charlie Show", "no_space"),
    }

    # If only untagged stuck downloads exist, neither Radarr nor Sonarr get_tags is called.
    radarr_tag_fetches = 0
    sonarr_tag_fetches = 0
    stuck_items[:] = [
        {"hash": "u1", "title": "Untagged", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": []},
    ]
    assert await watchdog._check_stuck_downloads_notifications(state) == 0
    assert radarr_tag_fetches == 0
    assert sonarr_tag_fetches == 0

    # If only movie stuck downloads exist, only Radarr get_tags is called (0 Sonarr calls).
    stuck_items[:] = [
        {"hash": "m1", "title": "Only Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [101]},
    ]
    notified.clear()
    assert await watchdog._check_stuck_downloads_notifications(state) == 1
    assert radarr_tag_fetches == 1
    assert sonarr_tag_fetches == 0
    assert notified == [(users[0].id, "Only Movie", "stalled")]


@pytest.mark.asyncio
async def test_stuck_downloads_unconfigured_arr_fallback_notifies_regular_users(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """When neither Radarr nor Sonarr is configured (only qBittorrent), regular users see stuck downloads."""
    u = User(plex_uuid="qb-u1", plex_user_id="qb-1", username="alice", role=Role.USER)
    db.add(u)
    db.commit()
    db.refresh(u)
    db.add(
        PushSubscription(
            user_id=u.id,
            endpoint=f"https://fcm.googleapis.com/fcm/send/qb-{u.id}",
            p256dh="pub",
            auth="auth",
        )
    )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")

    async def fake_telemetry(_user, *, include_tags: bool = False):
        return {
            "downloads": [
                {"hash": "qb1", "title": "Untagged Torrent", "media_type": None, "stuck": True, "stuck_reason": "stalled"}
            ]
        }

    notified: list[tuple[int, str, str]] = []

    async def fake_notify(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        notified.append((user_id, title, reason))
        return 1

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_notify)

    sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())
    assert sent == 1
    assert notified == [(u.id, "Untagged Torrent", "stalled")]


@pytest.mark.asyncio
async def test_stuck_downloads_isolates_single_arr_tag_fetch_outage(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    """If Radarr get_tags fails once, watchdog logs once, skips Radarr matches, and still evaluates Sonarr."""
    alice = User(plex_uuid="iso-u1", plex_user_id="iso-1", username="alice", role=Role.USER)
    bob = User(plex_uuid="iso-u2", plex_user_id="iso-2", username="bob", role=Role.USER)
    db.add(alice)
    db.add(bob)
    db.commit()
    db.refresh(alice)
    db.refresh(bob)
    for u in (alice, bob):
        db.add(
            PushSubscription(
                user_id=u.id,
                endpoint=f"https://fcm.googleapis.com/fcm/send/iso-{u.id}",
                p256dh="pub",
                auth="auth",
            )
        )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    radarr_attempts = 0
    sonarr_attempts = 0

    async def failing_radarr_get_tags():
        nonlocal radarr_attempts
        radarr_attempts += 1
        raise RuntimeError("radarr timeout")

    async def ok_sonarr_get_tags():
        nonlocal sonarr_attempts
        sonarr_attempts += 1
        return [{"id": 50, "label": "pulsarr-user-alice"}]

    monkeypatch.setattr(radarr, "get_tags", failing_radarr_get_tags)
    monkeypatch.setattr(sonarr, "get_tags", ok_sonarr_get_tags)

    async def fake_telemetry(_user, *, include_tags: bool = False):
        return {
            "downloads": [
                {"hash": "m1", "title": "Radarr Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [50]},
                {"hash": "s1", "title": "Sonarr Show", "media_type": "show", "stuck": True, "stuck_reason": "stalled", "_tags": [50]},
                {"hash": "n1", "title": "Untyped Sonarr", "media_type": None, "stuck": True, "stuck_reason": "stalled", "_tags": [50]},
            ]
        }

    notified: list[tuple[int, str, str]] = []

    async def fake_notify(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        notified.append((user_id, title, reason))
        return 1

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_notify)

    with caplog.at_level(logging.WARNING, logger="app.watchdog"):
        sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())

    assert radarr_attempts == 1
    assert sonarr_attempts == 1
    radarr_warnings = [r for r in caplog.records if "Radarr tag lookup failed" in r.message]
    assert len(radarr_warnings) == 1
    assert sent == 2
    assert set(notified) == {
        (alice.id, "Sonarr Show", "stalled"),
        (alice.id, "Untyped Sonarr", "stalled"),
    }


def test_suppress_service_outage_handles_maintenance_breaker_and_repeated_failures(
    caplog: pytest.LogCaptureFixture,
):
    """_suppress_service_outage logs DEBUG on skips, transitions WARNING->DEBUG on repeats, and never catches CancelledError."""
    tracker = OutageTracker()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        with watchdog._suppress_service_outage(
            tracker,
            "qbit_throttle",
            "Plex-aware qBittorrent throttle",
            fail_label="Plex-aware qBittorrent throttle update",
        ):
            raise ServiceMaintenanceError("qbittorrent")

        assert tracker.is_in_outage("qbit_throttle") is False
        assert [r.message for r in caplog.records] == [
            "Plex-aware qBittorrent throttle skipped (maintenance mode)"
        ]
        assert caplog.records[0].levelno == logging.DEBUG

        caplog.clear()
        with watchdog._suppress_service_outage(
            tracker,
            "qbit_throttle",
            "Plex-aware qBittorrent throttle",
            fail_label="Plex-aware qBittorrent throttle update",
        ):
            raise CircuitBreakerOpenError("qbittorrent", retry_after=15)

        assert tracker.is_in_outage("qbit_throttle") is False
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert "Plex-aware qBittorrent throttle skipped (circuit breaker open):" in caplog.records[0].message

        caplog.clear()
        with watchdog._suppress_service_outage(
            tracker,
            "qbit_throttle",
            "Plex-aware qBittorrent throttle",
            fail_label="Plex-aware qBittorrent throttle update",
        ):
            raise RuntimeError("boom 1")

        assert tracker.is_in_outage("qbit_throttle") is True
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.WARNING
        assert caplog.records[0].message == "Plex-aware qBittorrent throttle update failed: boom 1"

        caplog.clear()
        with watchdog._suppress_service_outage(
            tracker,
            "qbit_throttle",
            "Plex-aware qBittorrent throttle",
            fail_label="Plex-aware qBittorrent throttle update",
        ):
            raise RuntimeError("boom 2")

        assert tracker.is_in_outage("qbit_throttle") is True
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert caplog.records[0].message == "Plex-aware qBittorrent throttle update still failing: boom 2"

        # Target-formatted logs and outages=None fallback
        caplog.clear()
        with watchdog._suppress_service_outage(
            None,
            "arr_searchable_tags:radarr",
            "Searchable tag sync",
            target="radarr",
        ):
            raise RuntimeError("radarr down")

        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.WARNING
        assert caplog.records[0].message == "Searchable tag sync failed for radarr: radarr down"

    with pytest.raises(asyncio.CancelledError):
        with watchdog._suppress_service_outage(tracker, "qbit_throttle", "Plex-aware qBittorrent throttle"):
            raise asyncio.CancelledError()


@pytest.mark.asyncio
async def test_sync_qbit_vpn_interface_without_state_handles_skips_and_warning_fallback(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    """sync_qbit_vpn_interface(state=None) logs DEBUG on skips and WARNING on generic exceptions."""
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")
    exc_to_raise: list[Exception] = [ServiceMaintenanceError("qbittorrent")]

    async def fake_get_preferences():
        raise exc_to_raise[0]

    monkeypatch.setattr(qbittorrent, "get_preferences", fake_get_preferences)

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        res_maint = await watchdog.sync_qbit_vpn_interface(state=None)
        assert res_maint == {"skipped": True, "rebound": False}
        assert [r.message for r in caplog.records] == [
            "qBittorrent VPN interface check skipped (maintenance mode)"
        ]
        assert caplog.records[0].levelno == logging.DEBUG

        caplog.clear()
        exc_to_raise[0] = CircuitBreakerOpenError("qbittorrent", retry_after=10)
        res_breaker = await watchdog.sync_qbit_vpn_interface(state=None)
        assert res_breaker == {"skipped": True, "rebound": False}
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert "qBittorrent VPN interface check skipped (circuit breaker open):" in caplog.records[0].message

        caplog.clear()
        exc_to_raise[0] = RuntimeError("qbit offline")
        res_err = await watchdog.sync_qbit_vpn_interface(state=None)
        assert res_err == {"skipped": True, "rebound": False}
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.WARNING
        assert caplog.records[0].message == "qBittorrent VPN interface check failed: qbit offline"


@pytest.mark.asyncio
async def test_send_discord_watchdog_alert_suppresses_maintenance_breaker_and_outages(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    """_send_discord_watchdog_alert skips unconfigured/maintenance/breaker at DEBUG and logs outages on transitions."""
    state = watchdog.WatchdogState()
    calls: list[str] = []
    outcome: list[Exception | None] = [None]

    async def fake_send_watchdog_alert(
        *,
        title: str,
        description: str,
        fields: list[dict] | None = None,
        severity: str = "problem",
    ) -> None:
        calls.append(title)
        if outcome[0] is not None:
            raise outcome[0]

    monkeypatch.setattr(discord, "send_watchdog_alert", fake_send_watchdog_alert)

    # Unconfigured: early return, no call, no log.
    monkeypatch.setattr(discord, "webhook_url", None)
    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog down alert",
            title="Service unreachable",
            description="Down",
        )
        assert calls == []
        assert caplog.records == []
        assert state.outages.is_in_outage("discord_alerts") is False

        # Configured from here on.
        monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/123/token")

        # Maintenance mode: DEBUG only, no outage recorded.
        outcome[0] = ServiceMaintenanceError("discord")
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog down alert",
            title="Service unreachable",
            description="Down",
        )
        assert state.outages.is_in_outage("discord_alerts") is False
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert caplog.records[0].message == "Watchdog down alert skipped (maintenance mode)"

        # Open circuit breaker: DEBUG only, no outage recorded.
        caplog.clear()
        outcome[0] = CircuitBreakerOpenError("discord", retry_after=25)
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog disk alert",
            title="Low disk",
            description="Low",
        )
        assert state.outages.is_in_outage("discord_alerts") is False
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert "Watchdog disk alert skipped (circuit breaker open):" in caplog.records[0].message

        # First failure: single WARNING and enters outage.
        caplog.clear()
        outcome[0] = IntegrationError("discord", "timed out")
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog down alert",
            title="Service unreachable",
            description="Down",
        )
        assert state.outages.is_in_outage("discord_alerts") is True
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.WARNING
        assert caplog.records[0].message == "Watchdog down alert failed: [discord] timed out"

        # Repeated failure from another alert type: downgraded to DEBUG.
        caplog.clear()
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog backup alert",
            title="Backup stale",
            description="Stale",
        )
        assert state.outages.is_in_outage("discord_alerts") is True
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.DEBUG
        assert caplog.records[0].message == "Watchdog backup alert still failing: [discord] timed out"

        # Recovery: single INFO and clears outage state.
        caplog.clear()
        outcome[0] = None
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog recovery alert",
            title="Service recovered",
            description="Online",
            severity="ok",
        )
        assert state.outages.is_in_outage("discord_alerts") is False
        assert len(caplog.records) == 1
        assert caplog.records[0].levelno == logging.INFO
        assert caplog.records[0].message == "Watchdog Discord alerts recovered"

        # Subsequent healthy alert: silent.
        caplog.clear()
        await watchdog._send_discord_watchdog_alert(
            state,
            "Watchdog recovery alert",
            title="Service recovered",
            description="Online",
            severity="ok",
        )
        assert caplog.records == []


@pytest.mark.asyncio
async def test_watchdog_check_once_emits_single_warning_for_multiple_discord_failures(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    """Multiple Discord alerts failing in one watchdog tick log only one WARNING."""
    state = watchdog.WatchdogState(failures={"plex": watchdog.STRIKES_BEFORE_ALERT - 1})
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/123/token")

    async def fake_probe_all():
        return {"plex": False}

    def fake_disk_reader(_drive: str) -> tuple[int, int, int]:
        gb = 1024**3
        return (100 * gb, 99 * gb, 1 * gb)

    async def noop_async(_state: watchdog.WatchdogState) -> int:
        return 0

    alert_titles: list[str] = []

    async def failing_discord_alert(*, title: str, **kwargs) -> None:
        alert_titles.append(title)
        raise IntegrationError("discord", "timed out")

    monkeypatch.setattr(watchdog, "get_disk_thresholds", lambda: (("C:\\", 10.0, 12.0),))
    monkeypatch.setattr(watchdog, "_check_stuck_downloads_notifications", noop_async)
    monkeypatch.setattr(watchdog, "_check_pending_approvals_notifications", noop_async)
    monkeypatch.setattr(watchdog, "_check_leaving_soon_notifications", noop_async)
    monkeypatch.setattr(discord, "send_watchdog_alert", failing_discord_alert)

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        result = await watchdog.watchdog_check_once(
            state,
            service_prober=fake_probe_all,
            disk_reader=fake_disk_reader,
            now=1000.0,
        )

    assert result["newly_down"] == ["plex"]
    assert len(result["low_disks"]) == 1
    assert len(alert_titles) == 2
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    debugs = [r for r in caplog.records if r.levelno == logging.DEBUG and "still failing" in r.message]
    assert len(warnings) == 1
    assert "Watchdog down alert failed: [discord] timed out" in warnings[0].message
    assert len(debugs) == 1
    assert "Watchdog disk alert still failing: [discord] timed out" in debugs[0].message


@pytest.mark.asyncio
async def test_stuck_downloads_prefilters_subscribed_users_and_skips_tag_lookups_when_unsubscribed(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Regular users without PushSubscription rows are skipped; zero subscribed users skips tag lookups."""
    unsub = User(plex_uuid="unsub-u1", plex_user_id="unsub-1", username="unsub_user", role=Role.USER)
    db.add(unsub)
    db.commit()
    db.refresh(unsub)

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    radarr_calls = 0
    sonarr_calls = 0

    async def fake_radarr_tags(usernames: list[str]) -> dict[str, set[int]]:
        nonlocal radarr_calls
        radarr_calls += 1
        return {u.lower(): {10} for u in usernames}

    async def fake_sonarr_tags(usernames: list[str]) -> dict[str, set[int]]:
        nonlocal sonarr_calls
        sonarr_calls += 1
        return {u.lower(): {20} for u in usernames}

    async def fake_telemetry(_user, *, include_tags: bool = False):
        return {
            "downloads": [
                {"hash": "h1", "title": "Stuck Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [10]},
                {"hash": "h2", "title": "Stuck Show", "media_type": "show", "stuck": True, "stuck_reason": "stalled", "_tags": [20]},
            ]
        }

    notified: list[int] = []

    async def fake_notify(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        notified.append(user_id)
        return 1

    monkeypatch.setattr(radarr, "get_user_tag_ids_map", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_user_tag_ids_map", fake_sonarr_tags)
    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_notify)

    # No subscribed regular user -> 0 tag lookups and 0 pushes.
    sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())
    assert sent == 0
    assert radarr_calls == 0
    assert sonarr_calls == 0
    assert notified == []

    # Add a subscribed user -> only the subscribed user is queried/notified.
    sub = User(plex_uuid="sub-u1", plex_user_id="sub-1", username="sub_user", role=Role.USER, locale="en")
    db.add(sub)
    db.commit()
    db.refresh(sub)
    db.add(
        PushSubscription(
            user_id=sub.id,
            endpoint="https://fcm.googleapis.com/fcm/send/sub-only",
            p256dh="pub",
            auth="auth",
        )
    )
    db.commit()

    sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())
    assert sent == 2
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert notified == [sub.id, sub.id]


@pytest.mark.asyncio
async def test_stuck_downloads_parallelizes_arr_tag_lookups_with_latency_speedup(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Radarr and Sonarr user tag-map lookups run concurrently via asyncio.gather."""
    sub = User(plex_uuid="par-u1", plex_user_id="par-1", username="alice", role=Role.USER, locale="en")
    db.add(sub)
    db.commit()
    db.refresh(sub)
    db.add(
        PushSubscription(
            user_id=sub.id,
            endpoint="https://fcm.googleapis.com/fcm/send/par-1",
            p256dh="pub",
            auth="auth",
        )
    )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    in_flight = 0
    max_in_flight = 0
    delay = 0.08

    async def slow_radarr_tags(_usernames: list[str]) -> dict[str, set[int]]:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {"alice": {101}}
        finally:
            in_flight -= 1

    async def slow_sonarr_tags(_usernames: list[str]) -> dict[str, set[int]]:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {"alice": {202}}
        finally:
            in_flight -= 1

    async def fake_telemetry(_user, *, include_tags: bool = False):
        return {
            "downloads": [
                {"hash": "m1", "title": "Movie A", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [101]},
                {"hash": "s1", "title": "Show B", "media_type": "show", "stuck": True, "stuck_reason": "stalled", "_tags": [202]},
            ]
        }

    async def fake_notify(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        return 1

    monkeypatch.setattr(radarr, "get_user_tag_ids_map", slow_radarr_tags)
    monkeypatch.setattr(sonarr, "get_user_tag_ids_map", slow_sonarr_tags)
    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_notify)

    t0 = time.monotonic()
    sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())
    elapsed = time.monotonic() - t0

    assert sent == 2
    assert max_in_flight == 2
    # Serial execution would take >= 2 * delay (0.16s); parallel finishes near 1 * delay.
    assert elapsed < delay * 1.75


@pytest.mark.asyncio
async def test_stuck_downloads_bounds_push_concurrency_passes_locale_and_isolates_errors(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Stuck-download pushes run with bounded concurrency, pass pre-loaded locale, and isolate errors."""
    monkeypatch.setattr(watchdog, "HOUSEKEEPING_CONCURRENCY", 3)
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")

    users: list[User] = []
    for idx in range(6):
        u = User(
            plex_uuid=f"bnd-u-{idx}",
            plex_user_id=f"bnd-{idx}",
            username=f"user{idx}",
            role=Role.USER,
            locale="en" if idx % 2 == 0 else "el",
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)
        db.add(
            PushSubscription(
                user_id=u.id,
                endpoint=f"https://fcm.googleapis.com/fcm/send/bnd-{u.id}",
                p256dh="pub",
                auth="auth",
            )
        )
    db.commit()

    async def fake_radarr_tags(usernames: list[str]) -> dict[str, set[int]]:
        return {uname.lower(): {500} for uname in usernames}

    async def fake_telemetry(_user, *, include_tags: bool = False):
        return {
            "downloads": [
                {"hash": "h-shared", "title": "Shared Movie", "media_type": "movie", "stuck": True, "stuck_reason": "stalled", "_tags": [500]},
            ]
        }

    in_flight = 0
    max_in_flight = 0
    delay = 0.05
    received_locales: dict[int, str | None] = {}

    async def slow_notify(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            received_locales[user_id] = locale
            if user_id == users[2].id:
                raise RuntimeError("push endpoint failure")
            return 1
        finally:
            in_flight -= 1

    monkeypatch.setattr(radarr, "get_user_tag_ids_map", fake_radarr_tags)
    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", slow_notify)

    t0 = time.monotonic()
    sent = await watchdog._check_stuck_downloads_notifications(watchdog.WatchdogState())
    elapsed = time.monotonic() - t0

    assert sent == 5
    assert max_in_flight == 3
    # 6 items at concurrency 3 take ~2 batches (0.10s) vs 6 serial (0.30s).
    assert elapsed < delay * 4.5
    assert received_locales == {u.id: u.locale for u in users}


@pytest.mark.asyncio
async def test_notify_user_stuck_download_uses_preloaded_locale_without_user_query_and_falls_back(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    """Passing locale avoids querying User; omitting locale preserves DB lookup fallback."""
    en_user = User(
        plex_uuid="loc-en-u1",
        plex_user_id="loc-en-1",
        username="en_viewer",
        role=Role.USER,
        locale="en",
    )
    db.add(en_user)
    db.commit()
    db.refresh(en_user)

    delivered: list[tuple[int, str, str, str, str]] = []

    async def fake_notify_user(user_id: int, title: str, body: str, url: str = "/", tag: str = "") -> int:
        delivered.append((user_id, title, body, url, tag))
        return 1

    monkeypatch.setattr(push, "notify_user", fake_notify_user)

    user_queries: list[str] = []

    def _track_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        if "FROM users" in statement:
            user_queries.append(statement)

    event.listen(engine, "before_cursor_execute", _track_sql)
    try:
        # 1. Pre-loaded locale -> zero User SQL queries.
        sent = await push.notify_user_stuck_download(
            en_user.id, "Dune", "no_space", locale="en"
        )
        assert sent == 1
        assert len(user_queries) == 0
        assert delivered[-1][1] == push._COPY["en"]["dl_stuck_title"]
        assert "disk space" in delivered[-1][2].lower()

        # 2. Backward-compatible call without locale -> falls back to DB lookup.
        sent_fallback = await push.notify_user_stuck_download(
            en_user.id, "Dune", "no_space"
        )
        assert sent_fallback == 1
        assert len(user_queries) == 1
        assert delivered[-1][1] == push._COPY["en"]["dl_stuck_title"]
        assert "disk space" in delivered[-1][2].lower()
    finally:
        event.remove(engine, "before_cursor_execute", _track_sql)


def test_default_disk_usage_catches_oserror_on_exists_and_disk_usage(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    orig_exists = watchdog.Path.exists

    def _boom_exists(self):
        if str(self) == "/mnt/unmounted":
            raise PermissionError(13, "Permission denied", str(self))
        return orig_exists(self)

    monkeypatch.setattr(watchdog.Path, "exists", _boom_exists)
    with caplog.at_level(logging.WARNING, logger="app.watchdog"):
        assert watchdog._default_disk_usage("/mnt/unmounted") is None
    assert any("/mnt/unmounted" in rec.message for rec in caplog.records)

    caplog.clear()
    monkeypatch.setattr(watchdog.Path, "exists", lambda _self: True)

    def _boom_disk_usage(path: str):
        raise OSError(5, "Input/output error", path)

    monkeypatch.setattr(watchdog.shutil, "disk_usage", _boom_disk_usage)
    with caplog.at_level(logging.WARNING, logger="app.watchdog"):
        assert watchdog._default_disk_usage("/mnt/failing") is None
    assert any("/mnt/failing" in rec.message for rec in caplog.records)


@pytest.mark.asyncio
async def test_watchdog_check_once_isolates_drive_oserror_and_continues_alerts_and_pushes(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    gib = 1024**3
    monkeypatch.setattr(
        watchdog,
        "get_disk_thresholds",
        lambda: [("D:\\", 50.0, 60.0), ("E:\\", 100.0, 120.0)],
    )
    monkeypatch.setattr(watchdog, "is_service_in_maintenance", lambda _name: False)

    sent_alerts: list[tuple[str, str]] = []

    async def fake_discord_alert(_state, context: str, *, title: str, **_kwargs):
        sent_alerts.append((context, title))

    monkeypatch.setattr(watchdog, "_send_discord_watchdog_alert", fake_discord_alert)

    proactive_called = []

    async def fake_stuck(_state) -> int:
        proactive_called.append("stuck")
        return 1

    async def fake_approvals(_state) -> int:
        proactive_called.append("approvals")
        return 0

    async def fake_leaving(_state) -> int:
        proactive_called.append("leaving")
        return 2

    monkeypatch.setattr(watchdog, "_check_stuck_downloads_notifications", fake_stuck)
    monkeypatch.setattr(watchdog, "_check_pending_approvals_notifications", fake_approvals)
    monkeypatch.setattr(watchdog, "_check_leaving_soon_notifications", fake_leaving)

    async def fake_prober() -> dict[str, bool]:
        return {"plex": False}

    def flaky_disk_reader(drive: str) -> tuple[int, int, int] | None:
        if drive == "D:\\":
            raise OSError(5, "Input/output error", drive)
        return (500 * gib, 450 * gib, 50 * gib)

    state = watchdog.WatchdogState()
    # Pre-seed 1 failure so the next probe crosses STRIKES_BEFORE_ALERT (2).
    state.failures["plex"] = watchdog.STRIKES_BEFORE_ALERT - 1

    with caplog.at_level(logging.WARNING, logger="app.watchdog"):
        result = await watchdog.watchdog_check_once(
            state,
            service_prober=fake_prober,
            disk_reader=flaky_disk_reader,
            now=2000.0,
        )

    assert result["newly_down"] == ["plex"]
    assert result["low_disks"] == [("E:\\", 50.0, 100.0)]
    assert result["proactive_pushes"] == 3
    assert proactive_called == ["stuck", "approvals", "leaving"]
    assert any(ctx == "Watchdog down alert" for ctx, _ in sent_alerts)
    assert any(ctx == "Watchdog disk alert" for ctx, _ in sent_alerts)
    assert any("D:\\" in rec.message for rec in caplog.records)


@pytest.mark.asyncio
async def test_housekeeping_loop_runs_backup_and_state_persistence_when_watchdog_fails(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(watchdog, "HEALTH_INITIAL_DELAY_SECONDS", 0.0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INITIAL_DELAY_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INITIAL_DELAY_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "WATCHDOG_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INTERVAL_SECONDS", 10.0)
    monkeypatch.setattr(watchdog, "load_persisted_state", lambda _s: None)

    executed: list[str] = []
    done = asyncio.Event()

    async def boom_watchdog(_state):
        executed.append("watchdog")
        raise RuntimeError("unexpected watchdog failure")

    async def ok_backup(_state):
        executed.append("backup")
        return {"ok": True}

    def ok_save(_state):
        executed.append("save")
        done.set()

    monkeypatch.setattr(watchdog, "watchdog_check_once", boom_watchdog)
    monkeypatch.setattr(watchdog, "check_backup_freshness", ok_backup)
    monkeypatch.setattr(watchdog, "save_persisted_state", ok_save)

    task = asyncio.create_task(watchdog.housekeeping_loop())
    try:
        await asyncio.wait_for(done.wait(), timeout=1.0)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert executed == ["watchdog", "backup", "save"]




