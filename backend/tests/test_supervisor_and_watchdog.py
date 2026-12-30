"""Tests for supervised background tasks, watchdog parallelization/config, and SQLite hygiene."""

from __future__ import annotations

import asyncio
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session, select

from app import watchdog
from app.config import settings
from app.db import begin_immediate, engine, open_session
from app.main import app
from app.models import WatchdogStateEntry
from app.routers import status as status_router
from app.supervisor import TaskHealthRegistry, compute_backoff, run_forever, task_health


@pytest.mark.asyncio
async def test_run_forever_records_heartbeats_and_detects_staleness():
    """run_forever records healthy heartbeats and marks tasks stale after 3x interval."""
    fake_now = 100.0
    registry = TaskHealthRegistry(clock=lambda: fake_now)
    runs = 0

    async def tick() -> None:
        nonlocal runs
        runs += 1

    async def fast_sleep(_delay: float) -> None:
        await asyncio.sleep(0)

    task = asyncio.create_task(
        run_forever("demo", tick, interval=10.0, timeout=5.0, health=registry, sleep_fn=fast_sleep)
    )
    try:
        while runs < 2:
            await asyncio.sleep(0)
        snap = registry.snapshot(now=100.0)
        assert snap["demo"]["healthy"] is True
        assert snap["demo"]["stale"] is False
        assert snap["demo"]["runs"] >= 2
        assert registry.all_healthy(now=100.0) is True

        # Advance past 3 * interval_s -> stale and unhealthy
        stale_snap = registry.snapshot(now=135.0)
        assert stale_snap["demo"]["stale"] is True
        assert stale_snap["demo"]["healthy"] is False
        assert registry.all_healthy(now=135.0) is False
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_run_forever_catches_timeouts_and_backs_off():
    """Hung ticks time out, record consecutive failures, and apply bounded backoff."""
    registry = TaskHealthRegistry()
    sleeps: list[float] = []
    attempts = 0
    done_ev = asyncio.Event()

    async def hung_tick() -> None:
        nonlocal attempts
        attempts += 1
        if attempts >= 2:
            done_ev.set()
        await asyncio.sleep(10)

    async def record_sleep(delay: float) -> None:
        sleeps.append(delay)
        await asyncio.sleep(0)

    task = asyncio.create_task(
        run_forever(
            "hung",
            hung_tick,
            interval=1.0,
            timeout=0.02,
            health=registry,
            backoff_base=2.0,
            backoff_max=10.0,
            sleep_fn=record_sleep,
        )
    )
    try:
        await asyncio.wait_for(done_ev.wait(), timeout=2.0)
        await asyncio.sleep(0.05)
        snap = registry.snapshot()
        assert snap["hung"]["consecutive_failures"] >= 1
        assert snap["hung"]["healthy"] is False
        assert "TimeoutError" in (snap["hung"]["last_error"] or "")
        assert sleeps and sleeps[0] == pytest.approx(2.0)
        assert compute_backoff(1, base=5.0, maximum=300.0) == 5.0
        assert compute_backoff(3, base=5.0, maximum=300.0) == 20.0
        assert compute_backoff(20, base=5.0, maximum=300.0) == 300.0
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


def test_health_endpoint_exposes_supervised_task_status():
    """GET /api/health reports supervised task status and staleness without breaking liveness."""
    task_health.clear()
    try:
        task_health.register("probe_task", interval_s=10.0, timeout_s=5.0)
        task_health.ok("probe_task")
        client = TestClient(app)
        resp = client.get("/api/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["tasks_healthy"] is True
        assert body["tasks"]["probe_task"]["healthy"] is True
        assert body["tasks"]["probe_task"]["runs"] == 1
    finally:
        task_health.clear()


def test_watchdog_configurable_disk_paths_and_local_services(monkeypatch: pytest.MonkeyPatch):
    """Watchdog respects configurable disk paths and disables hardcoded 127.0.0.1 on non-Windows."""
    monkeypatch.setattr(settings, "watchdog_disk_paths", "/mnt/media:25:30,/data")
    thresholds = watchdog.get_disk_thresholds()
    assert thresholds == (("/mnt/media", 25.0, 30.0), ("/data", 10.0, 12.0))

    monkeypatch.setattr(settings, "watchdog_local_services", "")
    assert watchdog.get_local_http_services() == ()

    monkeypatch.setattr(
        settings,
        "watchdog_local_services",
        "prowlarr=http://prowlarr:9696/ping, bazarr=http://bazarr:6767/bazarr/",
    )
    assert watchdog.get_local_http_services() == (
        ("prowlarr", "http://prowlarr:9696/ping"),
        ("bazarr", "http://bazarr:6767/bazarr/"),
    )

    monkeypatch.setattr(settings, "watchdog_local_services", None)
    monkeypatch.setattr(watchdog.sys, "platform", "linux")
    assert watchdog.get_local_http_services() == ()


def test_disk_metrics_isolates_per_drive_errors(monkeypatch: pytest.MonkeyPatch):
    """A disconnected drive raising OSError must not crash status_router.get_disk_metrics."""
    monkeypatch.setattr(
        watchdog,
        "get_disk_thresholds",
        lambda: (("C:\\", 10.0, 12.0), ("Z:\\", 50.0, 60.0)),
    )

    def flaky_usage(path: str) -> tuple[int, int, int] | None:
        if path == "Z:\\":
            raise OSError("device not ready")
        gb = 1024**3
        return (500 * gb, 200 * gb, 300 * gb)

    monkeypatch.setattr(watchdog, "_default_disk_usage", flaky_usage)
    disks = status_router.get_disk_metrics()
    assert len(disks) == 2
    by_path = {d["path"]: d for d in disks}
    assert by_path["C:\\"]["free_gb"] == 300.0
    assert by_path["C:\\"]["low"] is False
    assert "error" in by_path["Z:\\"]
    assert by_path["Z:\\"]["free_gb"] is None


@pytest.mark.asyncio
async def test_watchdog_check_once_isolates_disk_errors_and_runs_sweeps_in_parallel(
    monkeypatch: pytest.MonkeyPatch,
):
    """Per-drive disk errors are isolated and proactive sweeps execute concurrently."""
    monkeypatch.setattr(
        watchdog,
        "get_disk_thresholds",
        lambda: (("C:\\", 10.0, 12.0), ("Z:\\", 50.0, 60.0)),
    )

    def flaky_reader(path: str) -> tuple[int, int, int] | None:
        if path == "Z:\\":
            raise OSError("offline drive")
        gb = 1024**3
        return (100 * gb, 95 * gb, 5 * gb)

    async def fake_prober() -> dict[str, bool]:
        return {}

    async def slow_sweep(_state) -> int:
        await asyncio.sleep(0.06)
        return 1

    monkeypatch.setattr(watchdog, "_check_stuck_downloads_notifications", slow_sweep)
    monkeypatch.setattr(watchdog, "_check_pending_approvals_notifications", slow_sweep)
    monkeypatch.setattr(watchdog, "_check_leaving_soon_notifications", slow_sweep)
    monkeypatch.setattr(watchdog.discord, "webhook_url", None)

    state = watchdog.WatchdogState()
    t0 = time.monotonic()
    result = await watchdog.watchdog_check_once(
        state,
        service_prober=fake_prober,
        disk_reader=flaky_reader,
    )
    elapsed = time.monotonic() - t0

    assert len(result["low_disks"]) == 1
    assert result["low_disks"][0][0] == "C:\\"
    assert result["proactive_pushes"] == 3
    # 3 sweeps of 0.06s each run in parallel (~0.06s, well under sequential 0.18s)
    assert elapsed < 0.16


def test_sqlite_cache_size_4mb_and_begin_immediate_serialization():
    """SQLite cache_size is 4MB (-4000) and BEGIN IMMEDIATE serializes check-then-write."""
    with open_session() as session:
        cache_size = session.exec(text("PRAGMA cache_size")).scalar_one()
        assert cache_size == -4000

    # Verify concurrent check-then-write under BEGIN IMMEDIATE never exceeds quota cap=2.
    prefix = f"test_imm_{time.monotonic_ns()}:"

    def try_claim(idx: int) -> bool:
        with open_session() as session:
            begin_immediate(session)
            existing = session.exec(
                select(WatchdogStateEntry).where(WatchdogStateEntry.key.startswith(prefix))
            ).all()
            if len(existing) >= 2:
                session.rollback()
                return False
            session.add(WatchdogStateEntry(key=f"{prefix}{idx}", value="1"))
            session.commit()
            return True

    with ThreadPoolExecutor(max_workers=6) as pool:
        outcomes = list(pool.map(try_claim, range(6)))

    assert sum(1 for ok in outcomes if ok) == 2
