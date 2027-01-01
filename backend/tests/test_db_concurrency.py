"""Tests for SQLite WAL mode, performance PRAGMAs, and concurrent write safety."""

import asyncio
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from sqlalchemy import event, text
from sqlmodel import Session, SQLModel, create_engine, select

from app.db import engine, run_db
from app.models import RequestAudit, Role, User


def test_sqlite_pragmas_configured():
    """Verify that every new SQLite connection receives the optimized concurrency settings."""
    with engine.connect() as conn:
        journal_mode = conn.execute(text("PRAGMA journal_mode")).scalar()
        assert str(journal_mode).lower() == "wal"

        synchronous = conn.execute(text("PRAGMA synchronous")).scalar()
        # 1 = NORMAL
        assert synchronous in {1, "1", "NORMAL"}

        busy_timeout = conn.execute(text("PRAGMA busy_timeout")).scalar()
        assert busy_timeout >= 30000

        foreign_keys = conn.execute(text("PRAGMA foreign_keys")).scalar()
        assert foreign_keys == 1

        temp_store = conn.execute(text("PRAGMA temp_store")).scalar()
        # 2 = MEMORY
        assert temp_store in {2, "2", "MEMORY"}


def test_concurrent_writes_dont_lock(viewer: User):
    """Verify that multiple concurrent threads writing to SQLite do not encounter lock errors."""
    def write_record(index: int) -> int:
        with Session(engine) as session:
            audit = RequestAudit(
                user_id=viewer.id,
                media_type="movie",
                title=f"Concurrent Test Movie {index}",
                backend="test",
                result="submitted",
            )
            session.add(audit)
            session.commit()
            session.refresh(audit)
            return audit.id

    # Execute 25 writes across 5 concurrent worker threads
    num_writes = 25
    with ThreadPoolExecutor(max_workers=5) as executor:
        audit_ids = list(executor.map(write_record, range(num_writes)))

    assert len(audit_ids) == num_writes
    assert len(set(audit_ids)) == num_writes

    with Session(engine) as session:
        count = len(session.exec(select(RequestAudit).where(RequestAudit.backend == "test")).all())
        assert count == num_writes


@pytest.mark.asyncio
async def test_run_db_keeps_event_loop_responsive_under_write_lock(tmp_path: Path):
    """Offloaded run_db writes must keep event-loop lag < 20 ms during a 300 ms write lock."""
    db_path = tmp_path / "lock_lag_test.db"
    wal_engine = create_engine(
        f"sqlite:///{db_path}",
        echo=False,
        connect_args={"check_same_thread": False, "timeout": 30.0},
    )

    @event.listens_for(wal_engine, "connect")
    def _configure(dbapi_conn, _rec) -> None:
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=30000")
        cur.execute("PRAGMA foreign_keys=ON")
        cur.close()

    SQLModel.metadata.create_all(wal_engine)
    try:
        with Session(wal_engine, expire_on_commit=False) as setup_session:
            user = User(
                plex_uuid="lag-test-uuid",
                plex_user_id="4242",
                username="lag_tester",
                role=Role.USER,
                locale="en",
            )
            setup_session.add(user)
            setup_session.commit()
            setup_session.refresh(user)
            user_id = user.id

        lock_acquired = threading.Event()
        lock_duration_s = 0.30

        def _hold_write_lock() -> None:
            conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
            try:
                conn.execute("PRAGMA busy_timeout=30000")
                conn.execute("BEGIN IMMEDIATE")
                lock_acquired.set()
                time.sleep(lock_duration_s)
                conn.execute("COMMIT")
            finally:
                conn.close()

        # Measure event-loop heartbeat lag while an offloaded write waits on the lock.
        tick_interval_s = 0.01
        heartbeat_ticks = 0
        max_lag_ms = 0.0
        stop_heartbeat = asyncio.Event()

        async def _heartbeat() -> None:
            nonlocal heartbeat_ticks, max_lag_ms
            loop = asyncio.get_running_loop()
            next_tick = loop.time() + tick_interval_s
            while not stop_heartbeat.is_set():
                await asyncio.sleep(tick_interval_s)
                now = loop.time()
                lag_ms = max(0.0, (now - next_tick) * 1000.0)
                if lag_ms > max_lag_ms:
                    max_lag_ms = lag_ms
                heartbeat_ticks += 1
                next_tick = now + tick_interval_s

        locker = threading.Thread(target=_hold_write_lock, daemon=True)
        locker.start()
        assert lock_acquired.wait(timeout=2.0), "Background thread failed to acquire write lock"

        heartbeat_task = asyncio.create_task(_heartbeat())
        try:
            def _write_under_contention(session: Session) -> int | None:
                audit = RequestAudit(
                    user_id=user_id,
                    media_type="movie",
                    title="Contended Write Movie",
                    backend="test",
                    result="submitted",
                )
                session.add(audit)
                session.commit()
                session.refresh(audit)
                return audit.id

            written_id = await run_db(
                _write_under_contention,
                session_factory=lambda: Session(wal_engine, expire_on_commit=False),
            )
        finally:
            stop_heartbeat.set()
            await heartbeat_task
            locker.join(timeout=2.0)

        assert written_id is not None
        assert heartbeat_ticks >= 15, (
            f"Expected heartbeat to keep ticking during 300ms lock, got only {heartbeat_ticks} ticks"
        )
        assert max_lag_ms < 20.0, (
            f"Event-loop max lag was {max_lag_ms:.1f} ms (>= 20 ms) during 300ms SQLite write lock"
        )
    finally:
        wal_engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["admin", "watchdog", "push", "media_request"])
async def test_offloaded_module_calls_keep_event_loop_responsive_under_write_lock(
    scenario: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """Representative admin, watchdog, push, and media-request calls keep lag < 20 ms during a 300 ms lock."""
    from unittest.mock import AsyncMock

    from app import db as db_mod
    from app import media_requests, push, watchdog
    from app.integrations.plex_discover import plex_discover
    from app.integrations.pulsarr import pulsarr
    from app.models import Escalation, EscalationStatus, PushSubscription
    from app.services import admin_ops
    from tests.conftest import guard_event_loop_sqlite

    db_path = tmp_path / f"lock_lag_{scenario}.db"
    wal_engine = create_engine(
        f"sqlite:///{db_path}",
        echo=False,
        connect_args={"check_same_thread": False, "timeout": 30.0},
    )

    @event.listens_for(wal_engine, "connect")
    def _configure(dbapi_conn, _rec) -> None:
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=30000")
        cur.execute("PRAGMA foreign_keys=ON")
        cur.close()

    SQLModel.metadata.create_all(wal_engine)
    monkeypatch.setattr(db_mod, "engine", wal_engine)
    monkeypatch.setattr(admin_ops, "engine", wal_engine)
    monkeypatch.setattr(watchdog, "engine", wal_engine)
    monkeypatch.setattr(push, "engine", wal_engine)

    try:
        with Session(wal_engine, expire_on_commit=False) as setup_session:
            user = User(
                plex_uuid=f"lag-{scenario}-uuid",
                plex_user_id="5151",
                username=f"lag_{scenario}",
                role=Role.USER,
                locale="en",
            )
            setup_session.add(user)
            setup_session.commit()
            setup_session.refresh(user)

            esc = Escalation(
                user_id=user.id,
                category="playback",
                summary="Lag test escalation",
                status=EscalationStatus.OPEN,
            )
            setup_session.add(esc)
            sub = PushSubscription(
                user_id=user.id,
                endpoint=f"https://push.example.test/lag/{scenario}",
                p256dh="BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
                auth="tBHItJI5svbpez7KI4CCXg",
            )
            setup_session.add(sub)
            setup_session.commit()
            setup_session.refresh(esc)
            esc_id = esc.id

        monkeypatch.setattr(push, "notify_escalation", AsyncMock(return_value=None))
        monkeypatch.setattr(push, "_deliver", AsyncMock(return_value=(201, "")))
        monkeypatch.setattr(plex_discover, "add_to_watchlist", AsyncMock(return_value=True))
        monkeypatch.setattr(pulsarr, "base_url", "")
        monkeypatch.setattr(pulsarr, "api_key", "")

        lock_acquired = threading.Event()
        lock_duration_s = 0.30

        def _hold_write_lock() -> None:
            conn = sqlite3.connect(str(db_path), timeout=30.0, isolation_level=None)
            try:
                conn.execute("PRAGMA busy_timeout=30000")
                conn.execute("BEGIN IMMEDIATE")
                lock_acquired.set()
                time.sleep(lock_duration_s)
                conn.execute("COMMIT")
            finally:
                conn.close()

        tick_interval_s = 0.01
        heartbeat_ticks = 0
        max_lag_ms = 0.0
        stop_heartbeat = asyncio.Event()

        async def _heartbeat() -> None:
            nonlocal heartbeat_ticks, max_lag_ms
            loop = asyncio.get_running_loop()
            next_tick = loop.time() + tick_interval_s
            while not stop_heartbeat.is_set():
                await asyncio.sleep(tick_interval_s)
                now = loop.time()
                lag_ms = max(0.0, (now - next_tick) * 1000.0)
                if lag_ms > max_lag_ms:
                    max_lag_ms = lag_ms
                heartbeat_ticks += 1
                next_tick = now + tick_interval_s

        locker = threading.Thread(target=_hold_write_lock, daemon=True)
        locker.start()
        assert lock_acquired.wait(timeout=2.0), "Background thread failed to acquire write lock"

        heartbeat_task = asyncio.create_task(_heartbeat())
        try:
            with guard_event_loop_sqlite(wal_engine):
                if scenario == "admin":
                    res = await admin_ops.reply_to_escalation(
                        None,
                        esc_id,
                        status=EscalationStatus.RESOLVED,
                        reply="Resolved under contention",
                    )
                    assert res["status"] == "resolved"
                elif scenario == "watchdog":
                    st = watchdog.WatchdogState()
                    st.alerted_down.add("plex")
                    await asyncio.to_thread(watchdog.save_persisted_state, st)
                elif scenario == "push":
                    delivered = await push.notify_user_leaving_soon(user.id, "Dune", 2)
                    assert delivered == 1
                elif scenario == "media_request":
                    res = await media_requests.submit_watchlist_request(
                        user,
                        None,
                        rating_key="rk-lag-1",
                        title="Lag Test Movie",
                        media_type="movie",
                        plex_token="tok-lag",
                    )
                    assert res["ok"] is True
        finally:
            stop_heartbeat.set()
            await heartbeat_task
            locker.join(timeout=2.0)

        assert heartbeat_ticks >= 15, (
            f"[{scenario}] Expected heartbeat to keep ticking during 300ms lock, got {heartbeat_ticks}"
        )
        assert max_lag_ms < 20.0, (
            f"[{scenario}] Event-loop max lag was {max_lag_ms:.1f} ms (>= 20 ms) during 300ms lock"
        )
    finally:
        wal_engine.dispose()
