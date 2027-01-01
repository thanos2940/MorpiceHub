"""SQLite engine and session management."""

import asyncio
import logging
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager
from datetime import timedelta
from typing import TypeVar

from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlmodel import Session, SQLModel, create_engine, delete

from app.config import settings

log = logging.getLogger(__name__)
T = TypeVar("T")

# check_same_thread=False is required because FastAPI runs handlers across a
# threadpool; SQLModel sessions are still created per-request so this is safe.
# timeout=30.0 instructs SQLite to wait up to 30s when another thread is writing.
engine = create_engine(
    settings.database_url,
    echo=False,
    connect_args={
        "check_same_thread": False,
        "timeout": 30.0,
    },
    pool_pre_ping=True,
)


@event.listens_for(Engine, "connect")
def _configure_sqlite(dbapi_connection, _connection_record) -> None:
    """Optimize SQLite for high concurrent performance and zero lock contention.

    - WAL (Write-Ahead Logging) allows concurrent readers and writers without blocking.
    - busy_timeout=30000 ensures threads wait up to 30s rather than throwing 'database locked'.
    - synchronous=NORMAL provides high durability in WAL mode while avoiding slow fsync calls.
    - cache_size=-4000 reserves 4MB memory cache per connection (bounded across pooled connections).
    - temp_store=MEMORY ensures sorting and temp tables are kept in RAM.
    - mmap_size=67108864 enables memory-mapped I/O up to 64MB.
    - foreign_keys=ON enforces relational integrity.
    """
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA busy_timeout=30000")
    cursor.execute("PRAGMA cache_size=-4000")
    cursor.execute("PRAGMA temp_store=MEMORY")
    cursor.execute("PRAGMA mmap_size=67108864")
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


def init_db() -> None:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    # Import for side effects: registers every table on SQLModel.metadata.
    from app import models  # noqa: F401

    SQLModel.metadata.create_all(engine)
    _add_missing_columns()
    _ensure_missing_indexes()
    log.info("Database ready at %s", settings.database_url)


def _add_missing_columns() -> None:
    """Add columns a model gained since its table was created.

    `create_all` only creates missing tables, so a new field on an existing
    table would otherwise fail every query against it. Only additive changes
    are handled — a new column must be nullable or have a plain default —
    which is all this app has needed. Idempotent; runs on every start.
    """
    from sqlalchemy import inspect, text

    inspector = inspect(engine)
    with engine.begin() as conn:
        for table in SQLModel.metadata.sorted_tables:
            if not inspector.has_table(table.name):
                continue
            present = {c["name"] for c in inspector.get_columns(table.name)}
            for column in table.columns:
                if column.name in present:
                    continue
                ddl = f'ALTER TABLE "{table.name}" ADD COLUMN "{column.name}" {column.type.compile(engine.dialect)}'
                default = getattr(column.default, "arg", None)
                if isinstance(default, bool):
                    ddl += f" NOT NULL DEFAULT {int(default)}"
                elif isinstance(default, (int, float)):
                    ddl += f" NOT NULL DEFAULT {default}"
                elif isinstance(default, str):
                    ddl += " NOT NULL DEFAULT '" + default.replace("'", "''") + "'"
                conn.execute(text(ddl))
                if column.index:
                    conn.execute(text(
                        f'CREATE INDEX IF NOT EXISTS "ix_{table.name}_{column.name}" '
                        f'ON "{table.name}" ("{column.name}")'
                    ))
                log.info("Added column %s.%s", table.name, column.name)


def _ensure_missing_indexes() -> None:
    """Create indexes that models gained on already-existing tables.

    `create_all` only creates indexes for newly created tables, and
    `_add_missing_columns` only creates indexes for newly added columns.
    Idempotent; runs on every start.
    """
    from sqlalchemy import inspect, text

    inspector = inspect(engine)
    with engine.begin() as conn:
        for table in SQLModel.metadata.sorted_tables:
            if not inspector.has_table(table.name):
                continue
            existing_names = {idx["name"] for idx in inspector.get_indexes(table.name)}
            for index in table.indexes:
                if not index.name or index.name in existing_names:
                    continue
                col_names = ", ".join(f'"{col.name}"' for col in index.columns)
                unique_kw = "UNIQUE " if index.unique else ""
                conn.execute(
                    text(
                        f'CREATE {unique_kw}INDEX IF NOT EXISTS "{index.name}" '
                        f'ON "{table.name}" ({col_names})'
                    )
                )
                log.info("Created index %s on %s (%s)", index.name, table.name, col_names)


def prune_old_rate_limit_events(days: int = 7) -> int:
    """Delete RateLimitEvent rows older than `days` days to prevent unbounded table growth."""
    from app.models import RateLimitEvent, utcnow

    cutoff = utcnow() - timedelta(days=max(1, int(days)))
    with open_session() as session:
        result = session.exec(
            delete(RateLimitEvent).where(RateLimitEvent.created_at < cutoff)
        )
        session.commit()
        deleted = int(result.rowcount or 0)
    if deleted > 0:
        log.info("Pruned %d RateLimitEvent row(s) older than %d days", deleted, days)
    return deleted


def open_session() -> Session:
    """Return a short-lived SQLModel Session bound to the global engine.

    Callers should use this as a context manager (``with open_session() as s:``)
    so the SQLite QueuePool connection is released immediately instead of being
    pinned across upstream network awaits.
    """
    return Session(engine, expire_on_commit=False)


async def run_db(
    fn: Callable[[Session], T],
    *,
    session_factory: Callable[[], AbstractContextManager[Session]] | None = None,
) -> T:
    """Run a synchronous SQLModel callable on a worker thread with a short-lived session.

    Opens and closes the session inside the worker thread so SQLite I/O and lock
    waits never block the asyncio event loop, and no attached ``Session`` is ever
    shared across threads or held across ``await`` boundaries.
    """
    factory = session_factory or open_session

    def _runner() -> T:
        with factory() as session:
            return fn(session)

    return await asyncio.to_thread(_runner)


async def run_with_session(
    session: Session | None,
    fn: Callable[[Session], T],
    *,
    session_factory: Callable[[], AbstractContextManager[Session]] | None = None,
) -> T:
    """Run ``fn(session)`` inline when a caller ``Session`` is injected, else offload via ``run_db``.

    Preserves caller-owned sessions (such as unit-test fixtures) on their
    originating thread without closing them, while ensuring production
    ``session=None`` calls open and close a short-lived SQLite session on a
    worker thread so SQLite I/O and lock waits never block the event loop.
    """
    if session is not None:
        return fn(session)
    return await run_db(fn, session_factory=session_factory)


def begin_immediate(session: Session) -> None:
    """Acquire a SQLite RESERVED write lock immediately before check-then-write paths.

    Prevents concurrent read-then-write transactions from both passing a quota
    check or hitting an immediate SQLITE_BUSY on read->write lock upgrade.
    """
    conn = session.connection()
    if conn.dialect.name != "sqlite":
        return
    if conn.in_transaction():
        # Commit any idle implicit transaction only if no dirty/new/deleted state exists,
        # otherwise issue BEGIN IMMEDIATE on a fresh driver transaction.
        if not (session.new or session.dirty or session.deleted):
            session.rollback()
            conn = session.connection()
        else:
            return
    conn.exec_driver_sql("BEGIN IMMEDIATE")


async def run_db_immediate(
    fn: Callable[[Session], T],
    *,
    session_factory: Callable[[], AbstractContextManager[Session]] | None = None,
) -> T:
    """Run a check-then-write SQLModel callable on a worker thread under BEGIN IMMEDIATE."""
    factory = session_factory or open_session

    def _runner() -> T:
        with factory() as session:
            begin_immediate(session)
            return fn(session)

    return await asyncio.to_thread(_runner)


def get_session() -> Iterator[Session]:
    with open_session() as session:
        yield session
