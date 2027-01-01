"""Test fixtures.

Environment is configured *before* importing app modules, because the settings
object and the SQLite engine are both created at import time.
"""

import atexit
import os
import shutil
import tempfile
from pathlib import Path

# Must precede any `app.*` import.
_REPO_ROOT = Path(__file__).resolve().parents[2]
os.environ["SESSION_SECRET"] = "test-secret-not-used-anywhere-real"
os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="morpicehub-test-")
os.environ["CONTENT_DIR"] = str(_REPO_ROOT / "content")

# In backend-only CI or fresh checkouts, `frontend/dist` has not been built yet.
# Stage a temporary STATIC_DIR from the committed `frontend/public` PWA assets
# plus a minimal built `index.html` so SPA/subpath routing tests pass without
# requiring Node/Vite, while still using the real `frontend/dist` when present.
if not os.environ.get("STATIC_DIR") and not (_REPO_ROOT / "frontend" / "dist" / "index.html").is_file():
    _static_tmp = Path(tempfile.mkdtemp(prefix="morpicehub-static-"))
    _public_dir = _REPO_ROOT / "frontend" / "public"
    if _public_dir.is_dir():
        shutil.copytree(_public_dir, _static_tmp, dirs_exist_ok=True)
    (_static_tmp / "assets").mkdir(exist_ok=True)
    (_static_tmp / "assets" / "index-test.js").write_text("", encoding="utf-8")
    (_static_tmp / "assets" / "index-test.css").write_text("", encoding="utf-8")
    (_static_tmp / "index.html").write_text(
        '<!doctype html><html><head>'
        '<script type="module" crossorigin src="/hub/assets/index-test.js"></script>'
        '<link rel="stylesheet" crossorigin href="/hub/assets/index-test.css">'
        '</head><body><div id="root"></div></body></html>\n',
        encoding="utf-8",
    )
    os.environ["STATIC_DIR"] = str(_static_tmp)
    atexit.register(shutil.rmtree, _static_tmp, True)

os.environ["PUBLIC_URL"] = "http://testserver"
os.environ["DEBUG"] = "false"
os.environ["PLEX_URL"] = ""
os.environ["PLEX_TOKEN"] = ""
os.environ["PLEX_MACHINE_ID"] = ""
os.environ["OWNER_DISPLAY_NAME"] = "Thanos"
os.environ["TAUTULLI_URL"] = ""
os.environ["TAUTULLI_API_KEY"] = ""
os.environ["RADARR_URL"] = ""
os.environ["RADARR_API_KEY"] = ""
os.environ["SONARR_URL"] = ""
os.environ["SONARR_API_KEY"] = ""
os.environ["PULSARR_URL"] = ""
os.environ["PULSARR_API_KEY"] = ""
os.environ["QBITTORRENT_URL"] = ""
os.environ["OMNISUB_URL"] = ""
os.environ["OMNISUB_API_KEY"] = ""
os.environ["MAINTAINERR_URL"] = ""
os.environ["DISCORD_WEBHOOK_URL"] = ""
os.environ["GEMINI_API_KEY"] = ""
os.environ["AUTO_UPDATE_ENABLED"] = "false"


def _ensure_static_dir() -> None:
    """Provide a fallback static directory when frontend/dist has not been built.

    CI runs the backend pytest job on a clean checkout without running Vite, so
    `frontend/dist` does not exist. Copying the real PWA assets from
    `frontend/public` plus a stub `index.html` lets `SPAStaticFiles` mount and
    allows subpath/PWA routing tests to run without requiring Node.
    """
    if os.environ.get("STATIC_DIR"):
        return
    if (_REPO_ROOT / "frontend" / "dist" / "index.html").is_file():
        return

    stub_dir = Path(tempfile.mkdtemp(prefix="morpicehub-static-"))
    public_dir = _REPO_ROOT / "frontend" / "public"
    if public_dir.is_dir():
        shutil.copytree(public_dir, stub_dir, dirs_exist_ok=True)
    assets_dir = stub_dir / "assets"
    assets_dir.mkdir(exist_ok=True)
    (assets_dir / "index-teststub1.js").write_text("// stub\n", encoding="utf-8")
    (assets_dir / "index-teststub1.css").write_text("/* stub */\n", encoding="utf-8")
    (stub_dir / "index.html").write_text(
        '<!doctype html><html><head>'
        '<script type="module" src="/hub/assets/index-teststub1.js"></script>'
        '<link rel="stylesheet" href="/hub/assets/index-teststub1.css">'
        '</head><body></body></html>\n',
        encoding="utf-8",
    )
    os.environ["STATIC_DIR"] = str(stub_dir)


_ensure_static_dir()

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlmodel import Session, SQLModel

from app.db import engine
from app.main import app
from app.models import Role, User
from app.security import COOKIE_NAME, issue_session


class EventLoopSQLiteError(AssertionError):
    """Raised when synchronous SQLite SQL executes directly on an active asyncio event loop."""


@contextmanager
def guard_event_loop_sqlite(target_engine: Any = Engine) -> Iterator[list[str]]:
    """Fail if any synchronous SQLite query executes on a thread with a running asyncio loop.

    Worker threads spawned by ``run_db`` / ``asyncio.to_thread`` or FastAPI's
    sync dependency threadpool have no running asyncio event loop and therefore
    pass cleanly. Violations are also recorded so ``except Exception:`` blocks
    inside best-effort helpers cannot silently swallow a regression.
    """
    violations: list[str] = []

    def _before_cursor_execute(_conn, _cursor, statement, _parameters, _context, _executemany):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        compact_sql = " ".join(str(statement).split())[:180]
        msg = f"Synchronous SQLite query executed on active asyncio event loop: {compact_sql}"
        violations.append(msg)
        raise EventLoopSQLiteError(msg)

    event.listen(target_engine, "before_cursor_execute", _before_cursor_execute)
    try:
        yield violations
    finally:
        event.remove(target_engine, "before_cursor_execute", _before_cursor_execute)

    if violations:
        raise EventLoopSQLiteError(
            "Detected synchronous SQLite execution on the active asyncio event loop:\n"
            + "\n".join(f"  - {v}" for v in violations)
        )


@pytest.fixture
def event_loop_sqlite_guard() -> Iterator[list[str]]:
    """Pytest fixture activating ``guard_event_loop_sqlite`` for the duration of a test."""
    with guard_event_loop_sqlite() as violations:
        yield violations


@pytest.fixture(autouse=True)
def fresh_upstream_caches():
    """Drop every TTL cache between tests.

    These caches are process-global on purpose — they exist so concurrent users
    share one upstream call. That also means one test's mocked library would
    otherwise still be answering in the next.
    """
    from app.agent.gemini import gemini as gemini_client
    from app.auth.plex_oauth import plex_tv
    from app.integrations.arr import radarr, sonarr
    from app.integrations.discord import discord
    from app.integrations.maintainerr import maintainerr
    from app.integrations.omnisub import omnisub
    from app.integrations.plex import plex
    from app.integrations.plex_discover import plex_discover
    from app.integrations.pulsarr import pulsarr
    from app.integrations.qbittorrent import qbittorrent
    from app.integrations.tautulli import tautulli
    from app.integrations.download_health import _tracker
    from app.routers.status import _compute_playback_checkup, _probe_integrations
    from app.routers.requests import (
        _matches_title,
        _normalize_title,
        _resolve_plex_url,
        _title_tokens,
        build_availability_index,
    )

    clients = [
        plex,
        tautulli,
        radarr,
        sonarr,
        pulsarr,
        qbittorrent,
        omnisub,
        maintainerr,
        discord,
        plex_discover,
        plex_tv,
    ]

    cached = [
        _probe_integrations,
        _compute_playback_checkup,
        build_availability_index,
        _resolve_plex_url,
        maintainerr.get_leaving_soon,
        plex.search,
        plex.get_metadata,
        plex.show_leaves,
        plex.get_recently_added,
        plex_discover.search,
        plex_discover.get_watchlist,
        tautulli.get_stream_data,
        qbittorrent.get_transfer_info,
        qbittorrent.get_torrents,
        pulsarr.get_approval_stats,
        radarr.get_health,
        radarr.get_queue,
        radarr.get_calendar,
        radarr.get_tags,
        radarr.get_library_movies,
        radarr.get_by_external_id,
        radarr.lookup,
        sonarr.get_health,
        sonarr.get_queue,
        sonarr.get_calendar,
        sonarr.get_tags,
        sonarr.get_library_series,
        sonarr.get_by_external_id,
        sonarr.lookup,
        _matches_title,
        _normalize_title,
        _title_tokens,
    ]

    def clear() -> None:
        from app import media_requests, push, subtitles, watchdog
        from app.agent.gemini import breaker as gemini_breaker
        from app.services.live_snapshot import live_collector

        for entry in cached:
            entry.cache_clear()
        pulsarr._clear_approval_caches()
        pulsarr.list_users.cache_clear()
        for svc in clients:
            svc.breaker.reset()
            svc._probe_outages.clear()
        for arr_svc in (radarr, sonarr):
            arr_svc.__dict__.pop("get_user_tag_ids", None)
            arr_svc.__dict__.pop("get_tag_id_for_user", None)
        for attr in ("search", "get_watchlist", "add_to_watchlist", "remove_from_watchlist"):
            plex_discover.__dict__.pop(attr, None)
        qbittorrent.reset_auth_backoff()
        watchdog._arr_tag_outages.clear()
        media_requests._availability_outages.clear()
        subtitles._subtitle_outages.clear()
        subtitles._last_refresh_degraded = False
        subtitles._clear_local_library_index_cache()
        push._ready_outages.clear()
        push._last_ready_check_degraded = False
        gemini_client.clear_google_search_capability_cache()
        gemini_client._probe_outages.clear()
        gemini_client.reset_rate_limits()
        gemini_breaker.reset()
        _tracker.reset()
        live_collector.reset()

    clear()
    yield
    clear()


@pytest.fixture(autouse=True)
def fresh_database():
    from app.integrations.base import reset_maintenance_state_cache

    reset_maintenance_state_cache()
    SQLModel.metadata.drop_all(engine)
    SQLModel.metadata.create_all(engine)
    yield
    reset_maintenance_state_cache()
    SQLModel.metadata.drop_all(engine)


@pytest.fixture
def db() -> Session:
    with Session(engine) as session:
        yield session


@pytest.fixture
def viewer(db: Session) -> User:
    user = User(
        plex_uuid="uuid-viewer",
        plex_user_id="1001",
        username="nikos",
        tautulli_user_id="1001",
        pulsarr_user_id="7",
        locale="el",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def owner(db: Session) -> User:
    user = User(
        plex_uuid="uuid-owner",
        plex_user_id="1",
        username="thanos",
        tautulli_user_id="1",
        role=Role.ADMIN,
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def client() -> TestClient:
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def as_viewer(client: TestClient, viewer: User) -> TestClient:
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    return client


@pytest.fixture
def as_owner(client: TestClient, owner: User) -> TestClient:
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    return client
