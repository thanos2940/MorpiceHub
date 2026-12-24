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
