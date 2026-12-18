"""Tests for decoupled 60s throttle/VPN loop and parallelized housekeeping waterfalls."""

from __future__ import annotations

import asyncio
import inspect
import itertools
import time
from datetime import UTC, datetime, timedelta

import pytest
from sqlmodel import Session

from app import main, push, watchdog
from app.integrations import arr as arr_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.maintainerr import maintainerr
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, RequestAudit, Role, User, WatchdogStateEntry, utcnow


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

    async def fake_coach(_state):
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
    watchdog_src = inspect.getsource(watchdog.watchdog_loop)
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

    # Housekeeping loop and watchdog_loop must not serialize housekeeping ahead of THROTTLE_POLL_SECONDS.
    assert "THROTTLE_POLL_SECONDS" not in housekeeping_src
    assert "sync_plex_qbit_throttle" not in housekeeping_src
    assert "sync_qbit_vpn_interface" not in housekeeping_src
    assert "THROTTLE_POLL_SECONDS" not in watchdog_src

    # FastAPI lifespan must launch and cancel both loops independently.
    assert "asyncio.create_task(throttle_loop())" in lifespan_src
    assert "asyncio.create_task(housekeeping_loop())" in lifespan_src
    assert "throttle_task.cancel()" in lifespan_src
    assert "housekeeping_task.cancel()" in lifespan_src
