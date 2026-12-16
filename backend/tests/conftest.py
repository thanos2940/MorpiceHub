"""Test fixtures.

Environment is configured *before* importing app modules, because the settings
object and the SQLite engine are both created at import time.
"""

import os
import shutil
import tempfile
from pathlib import Path

# Must precede any `app.*` import.
_REPO_ROOT = Path(__file__).resolve().parents[2]
os.environ["SESSION_SECRET"] = "test-secret-not-used-anywhere-real"
os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="morpicehub-test-")
os.environ["CONTENT_DIR"] = str(_REPO_ROOT / "content")
os.environ["PUBLIC_URL"] = "http://testserver"
os.environ["DEBUG"] = "false"
os.environ["RADARR_URL"] = ""
os.environ["RADARR_API_KEY"] = ""
os.environ["SONARR_URL"] = ""
os.environ["SONARR_API_KEY"] = ""
os.environ["MAINTAINERR_URL"] = ""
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

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlmodel import Session, SQLModel  # noqa: E402

from app.db import engine  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Role, User  # noqa: E402
from app.security import COOKIE_NAME, issue_session  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_upstream_caches():
    """Drop every TTL cache between tests.

    These caches are process-global on purpose — they exist so concurrent users
    share one upstream call. That also means one test's mocked library would
    otherwise still be answering in the next.
    """
    from app.integrations.arr import radarr, sonarr
    from app.integrations.maintainerr import maintainerr
    from app.integrations.plex import plex
    from app.integrations.qbittorrent import qbittorrent
    from app.integrations.tautulli import tautulli
    from app.integrations.download_health import _tracker
    from app.routers.status import _compute_playback_checkup, _probe_integrations
    from app.routers.requests import (
        _matches_title,
        _normalize_title,
        _title_tokens,
        build_availability_index,
    )

    cached = [
        _probe_integrations,
        _compute_playback_checkup,
        build_availability_index,
        maintainerr.get_leaving_soon,
        plex.search,
        plex.get_metadata,
        tautulli.get_stream_data,
        qbittorrent.get_transfer_info,
        qbittorrent.get_torrents,
        radarr.get_queue,
        radarr.get_tags,
        radarr.get_library_movies,
        radarr.get_by_external_id,
        radarr.lookup,
        sonarr.get_queue,
        sonarr.get_tags,
        sonarr.get_library_series,
        sonarr.get_by_external_id,
        sonarr.lookup,
        _matches_title,
        _normalize_title,
        _title_tokens,
    ]

    def clear() -> None:
        for entry in cached:
            entry.cache_clear()
        _tracker.reset()

    clear()
    yield
    clear()


@pytest.fixture(autouse=True)
def fresh_database():
    SQLModel.metadata.drop_all(engine)
    SQLModel.metadata.create_all(engine)
    yield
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
