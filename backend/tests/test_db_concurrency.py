"""Tests for SQLite WAL mode, performance PRAGMAs, and concurrent write safety."""

from concurrent.futures import ThreadPoolExecutor
from sqlalchemy import text
from sqlmodel import Session, select

from app.db import engine
from app.models import RequestAudit, User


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
