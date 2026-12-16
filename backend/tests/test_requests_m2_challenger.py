"""Empirical Challenger Test Suite for Milestone 2:
Selective Kickstart Backend & Resilient Search (/api/requests/me and /api/requests/auto-search).

Adversarially tests:
1. Exact Response Schemas and Field Contracts matching PROJECT.md.
2. Malformed Payloads, Boundary Values, Strange Types, and Security Strings.
3. Concurrency, Race Conditions, Cache Clearing Contention, and Multi-User Isolation.
4. IDOR Resistance across distinct user accounts.
5. Upstream Service Fault Injection, Daemon Outages, Timeouts, and Database Commit Failures.
6. Tagging (pulsarr-<username>) and Monitored Invariants across Movies, Shows, Seasons, and Episodes.
7. Availability Cache Invalidation Lifecycle.
8. Radarr Pre-Sync Creation & Failure Modes.
"""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session, select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.db import engine
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.main import app
from app.models import RequestAudit, User
from app.routers.requests import build_availability_index
from app.security import COOKIE_NAME, encrypt_token, issue_session


# ---------------------------------------------------------------------------
# Test Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture(autouse=True)
def fresh_arr_profiles_and_folders():
    """Drop cached folders, profiles, and tags between tests."""
    radarr.get_root_folders.cache_clear()
    radarr.get_quality_profiles.cache_clear()
    radarr.get_tags.cache_clear()
    sonarr.get_root_folders.cache_clear()
    sonarr.get_quality_profiles.cache_clear()
    sonarr.get_tags.cache_clear()
    yield
    radarr.get_root_folders.cache_clear()
    radarr.get_quality_profiles.cache_clear()
    radarr.get_tags.cache_clear()
    sonarr.get_root_folders.cache_clear()
    sonarr.get_quality_profiles.cache_clear()
    sonarr.get_tags.cache_clear()


@pytest.fixture(autouse=True)
def hermetic_downloads(monkeypatch):
    """Ensure download telemetry queries and Pulsarr limits stay hermetic without real daemon calls."""
    async def fake_dl(user):
        return {"available": True, "downloads": []}

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for meth in ("list_users", "get_quota_status", "get_pending_held_count", "get_user_watchlist", "get_approval_requests"):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


@pytest.fixture
def test_user(viewer: User, db: Session) -> User:
    viewer.plex_token_encrypted = encrypt_token("test-valid-plex-token-123")
    viewer.username = "nikos"
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def second_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-secondary-user",
        plex_user_id="2002",
        username="eleni",
        tautulli_user_id="2002",
        pulsarr_user_id="99",
        locale="el",
        plex_token_encrypted=encrypt_token("eleni-token-xyz"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def mock_radarr_ready(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "valid-radarr-key")
    return radarr


@pytest.fixture
def mock_sonarr_ready(monkeypatch):
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "valid-sonarr-key")
    return sonarr


@pytest.fixture
def mock_radarr_configured(mock_radarr_ready):
    return mock_radarr_ready


@pytest.fixture
def mock_sonarr_configured(mock_sonarr_ready):
    return mock_sonarr_ready


@pytest.fixture
def authed_client(client: TestClient, test_user: User) -> TestClient:
    client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
    return client


@pytest.fixture
def authed_second_client(client: TestClient, second_user: User) -> TestClient:
    client.cookies.set(COOKIE_NAME, issue_session(second_user.id))
    return client



# ===========================================================================
# 1. RADARR PRE-SYNC CREATION & FAILURE MODES
# ===========================================================================

class TestRadarrPreSyncCreationAndFailureModes:
    @respx.mock
    @pytest.mark.asyncio
    async def test_radarr_presync_creation_success_full_contract(
        self, client: TestClient, test_user: User, mock_radarr_ready, db: Session
    ):
        """Watchlist-only: auto-search refuses unsynced movies; internal allow_add=True adds with category tag."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{
                "title": "Interstellar",
                "year": 2014,
                "tmdbId": 157336,
                "titleSlug": "interstellar-157336",
                "images": [{"coverType": "poster", "url": "http://img/int.jpg"}],
            }]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "HD-1080p"}]
        )
        respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/movies"}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 90, "label": "non-anime"}]
        )
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(
            status_code=201, json={"id": 42, "label": "pulsarr-nikos"}
        )
        movie_route = respx.post("http://radarr.test:7878/api/v3/movie").respond(
            status_code=201,
            json={
                "id": 501,
                "title": "Interstellar",
                "year": 2014,
                "tmdbId": 157336,
                "monitored": True,
                "tags": [90],
                "hasFile": False,
            },
        )

        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Interstellar",
                "tmdb_id": 157336,
                "year": 2014,
                "media_type": "movie",
                "search_now": True,
            },
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["ok"] is False
        assert data["status"] == "watchlist_only"
        assert data["blocked_by_limit"] is False
        assert data["created_new"] is False
        assert data["already_existed"] is False
        assert data["command_sent"] is False
        assert data["monitored"] is False
        assert data["has_file"] is False
        assert data["search_initiated"] is False
        assert not movie_route.called
        assert not tag_post.called
        assert db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all() == []

        # Explicit internal allow_add=True path adds with category tag, never user tag
        internal_res = await radarr.add_or_search_movie(
            term="Interstellar",
            tmdb_id=157336,
            year=2014,
            username="nikos",
            search_now=True,
            allow_add=True,
        )
        assert internal_res["ok"] is True
        assert internal_res["movie_id"] == 501
        assert movie_route.called
        assert not tag_post.called
        sent_json = json.loads(movie_route.calls.last.request.read().decode())
        assert sent_json["title"] == "Interstellar"
        assert sent_json["tmdbId"] == 157336
        assert sent_json["qualityProfileId"] == 1
        assert sent_json["rootFolderPath"] == "/data/movies"
        assert sent_json["monitored"] is True
        assert sent_json["tags"] == [90]
        assert sent_json["addOptions"]["searchForMovie"] is True

    @respx.mock
    def test_radarr_presync_lookup_empty_returns_502(
        self, client: TestClient, test_user: User, mock_radarr_ready, db: Session
    ):
        """Lookup returns no candidate -> returns HTTP 502 with diagnostic detail."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(json=[])

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "NonExistentMovie12345", "tmdb_id": 999999, "media_type": "movie"},
        )
        assert resp.status_code == 502
        body = resp.json()
        assert body["error_code"] == "title_not_found"
        assert "Radarr" not in body["detail"]
        audits = db.exec(select(RequestAudit)).all()
        assert len(audits) == 0

    @respx.mock
    @pytest.mark.asyncio
    async def test_radarr_presync_no_quality_profiles_configured_returns_502(
        self, client: TestClient, test_user: User, mock_radarr_ready
    ):
        """Auto-search refuses unsynced movies cleanly; internal allow_add=True fails if no quality profiles."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Dune", "year": 2021, "tmdbId": 438631}]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(json=[])

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Dune", "tmdb_id": 438631, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "watchlist_only"

        with pytest.raises(IntegrationError, match="No quality profile configured."):
            await radarr.add_or_search_movie(
                term="Dune", tmdb_id=438631, year=2021, allow_add=True
            )

    @respx.mock
    @pytest.mark.asyncio
    async def test_radarr_presync_no_root_folders_configured_returns_502(
        self, client: TestClient, test_user: User, mock_radarr_ready
    ):
        """Auto-search refuses unsynced movies cleanly; internal allow_add=True fails if no root folders."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Dune", "year": 2021, "tmdbId": 438631}]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Standard"}]
        )
        respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(json=[])

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Dune", "tmdb_id": 438631, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "watchlist_only"

        with pytest.raises(IntegrationError, match="No root folder configured."):
            await radarr.add_or_search_movie(
                term="Dune", tmdb_id=438631, year=2021, allow_add=True
            )

    @respx.mock
    @pytest.mark.asyncio
    async def test_radarr_presync_add_movie_http_400_returns_502(
        self, client: TestClient, test_user: User, mock_radarr_ready
    ):
        """Auto-search never posts new movies; internal allow_add=True propagates HTTP 400 IntegrationError."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Conflicting Movie", "year": 2023, "tmdbId": 88888}]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Standard"}]
        )
        respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/movies"}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
        respx.post("http://radarr.test:7878/api/v3/movie").respond(
            status_code=400,
            json=[{"errorMessage": "Path already exists on disk for another movie."}],
        )

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Conflicting Movie", "tmdb_id": 88888, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "watchlist_only"

        with pytest.raises(IntegrationError, match="HTTP 400"):
            await radarr.add_or_search_movie(
                term="Conflicting Movie", tmdb_id=88888, allow_add=True
            )

    @respx.mock
    @pytest.mark.asyncio
    async def test_radarr_presync_without_search_now_does_not_fire_search(
        self, client: TestClient, test_user: User, mock_radarr_ready
    ):
        """Auto-search refuses unsynced items; internal allow_add=True with search_now=False omits search."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Silent Movie", "year": 2020, "tmdbId": 11111}]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Standard"}]
        )
        respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/movies"}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 42, "label": "pulsarr-nikos"}]
        )
        movie_post = respx.post("http://radarr.test:7878/api/v3/movie").respond(
            status_code=201,
            json={"id": 502, "title": "Silent Movie", "year": 2020, "tmdbId": 11111, "monitored": True},
        )

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Silent Movie", "tmdb_id": 11111, "media_type": "movie", "search_now": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "watchlist_only"
        assert data["command_sent"] is False
        assert data["created_new"] is False
        assert not movie_post.called

        internal = await radarr.add_or_search_movie(
            term="Silent Movie", tmdb_id=11111, search_now=False, allow_add=True
        )
        assert internal["ok"] is True
        assert internal["search_initiated"] is False
        sent_json = json.loads(movie_post.calls.last.request.read().decode())
        assert sent_json["addOptions"]["searchForMovie"] is False


# ===========================================================================
# 2. EXACT SCHEMA AND CONTRACT CONFORMANCE (PROJECT.md)
# ===========================================================================

class TestContractSchemaConformance:
    """Rigorous challenge that responses match the exact schema and types mandated by PROJECT.md."""

    def test_auto_search_movie_exact_contract_fields(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, **kwargs):
            return {
                "ok": True,
                "status": "searched_existing",
                "action": "searched_existing",
                "already_existed": True,
                "movie_id": 101,
                "title": "Inception",
                "year": 2010,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "MoviesSearch", "id": 55},
                "message": "Movie is monitored and auto-search dispatched.",
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Inception",
                "media_type": "movie",
                "year": 2010,
                "tmdb_id": 27205,
                "season": None,
                "episode": None,
                "request_id": None,
            },
        )
        assert resp.status_code == 200
        data = resp.json()

        assert data["status"] == "success"
        assert isinstance(data["status"], str)
        assert data["created_new"] is False
        assert isinstance(data["created_new"], bool)
        assert data["command_sent"] is True
        assert isinstance(data["command_sent"], bool)
        assert data["command_name"] == "MoviesSearch"
        assert data["monitored"] is True
        assert isinstance(data["message"], str)
        assert len(data["message"]) > 0

        assert data["ok"] is True
        assert data["already_existed"] is True
        assert data["has_file"] is False
        assert data["item"]["title"] == "Inception"
        assert data["item"]["year"] == 2010
        assert data["item"]["media_type"] == "movie"

    @pytest.mark.parametrize(
        "season,episode,expected_cmd",
        [
            (None, None, "SeriesSearch"),
            (2, None, "SeasonSearch"),
            (2, 4, "EpisodeSearch"),
            (None, 4, "EpisodeSearch"),
        ],
    )
    def test_auto_search_show_command_name_permutations(
        self,
        client: TestClient,
        test_user: User,
        mock_sonarr_ready,
        monkeypatch,
        season,
        episode,
        expected_cmd,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_series(term, **kwargs):
            return {
                "ok": True,
                "status": "searched_existing",
                "action": "searched_existing",
                "already_existed": True,
                "series_id": 202,
                "title": "Severance",
                "year": 2022,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": expected_cmd, "id": 77},
                "message": f"Dispatched {expected_cmd}",
            }

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_series)

        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Severance",
                "media_type": "show",
                "year": 2022,
                "season": season,
                "episode": episode,
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "success"
        assert data["command_sent"] is True
        assert data["command_name"] == expected_cmd
        assert data["monitored"] is True

    def test_auto_search_search_now_false_contract(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, search_now=True, **kwargs):
            return {
                "ok": True,
                "status": "added",
                "action": "added",
                "already_existed": False,
                "movie_id": 303,
                "title": "Silent Film",
                "year": 2023,
                "has_file": False,
                "search_initiated": search_now,
                "command": None,
                "message": "Added to Radarr without search.",
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Silent Film",
                "media_type": "movie",
                "year": 2023,
                "search_now": False,
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "success"
        assert data["created_new"] is True
        assert data["command_sent"] is False
        assert data["monitored"] is True

    def test_requests_me_item_schema_and_monitored_contract(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        mock_sonarr_ready,
        monkeypatch,
    ):
        audit_mon = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Monitored Movie",
            result="submitted",
            detail=json.dumps({"year": 2020}),
        )
        audit_unmon = RequestAudit(
            user_id=test_user.id,
            media_type="show",
            title="Unmonitored Show",
            result="submitted",
            detail=json.dumps({"year": 2021}),
        )
        audit_unsynced = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Ghost Unsynced Film",
            result="submitted",
            detail=json.dumps({"year": 2024}),
        )
        db.add_all([audit_mon, audit_unmon, audit_unsynced])
        db.commit()

        async def fake_movies():
            return [{"id": 1, "title": "Monitored Movie", "year": 2020, "monitored": True, "hasFile": False}]

        async def fake_series():
            return [{"id": 2, "title": "Unmonitored Show", "year": 2021, "monitored": False}]

        monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
        monkeypatch.setattr(sonarr, "get_library_series", fake_series)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.get("/api/requests/me")
        assert resp.status_code == 200
        reqs = {r["title"]: r for r in resp.json()["requests"]}

        assert reqs["Monitored Movie"]["monitored"] is True
        assert isinstance(reqs["Monitored Movie"]["progress"], (int, float))
        assert reqs["Monitored Movie"]["status"] in {"queued", "downloading", "completed", "stuck", "cancelled"}

        assert reqs["Unmonitored Show"]["monitored"] is False
        assert reqs["Ghost Unsynced Film"]["monitored"] is None


# ===========================================================================
# 3. MALFORMED PAYLOADS AND BOUNDARY CONDITIONS
# ===========================================================================

class TestAdversarialPayloadsAndBoundaries:
    """Stress tests boundary conditions, malformed payloads, injection vectors, and unusual types."""

    def test_missing_title_returns_422_unprocessable(self, client: TestClient, test_user: User):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"media_type": "movie"})
        assert resp.status_code == 422

    @pytest.mark.parametrize(
        "empty_title",
        [
            "",
            "   ",
            "\t\n  \r\n",
        ],
    )
    def test_blank_or_whitespace_title_does_not_crash_server(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
        empty_title,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, **kwargs):
            raise IntegrationError("radarr", f"Movie not found on Radarr lookup for {term}")

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post("/api/requests/auto-search", json={"title": empty_title, "media_type": "movie"})
        assert resp.status_code in (400, 422, 502)
        assert "500" not in str(resp.status_code)

    @pytest.mark.parametrize(
        "extreme_year",
        [-2000, -1, 0, 999999],
    )
    def test_boundary_years_handled_cleanly(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
        extreme_year,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, year=None, **kwargs):
            return {
                "ok": True,
                "status": "added_and_searched",
                "already_existed": False,
                "movie_id": 999,
                "title": term,
                "year": year,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "MoviesSearch"},
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Time Traveler", "media_type": "movie", "year": extreme_year},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "success"

    @pytest.mark.parametrize(
        "season_val,episode_val",
        [
            (0, 1),
            (-1, -1),
            (9999, 9999),
        ],
    )
    def test_boundary_seasons_and_episodes(
        self,
        client: TestClient,
        test_user: User,
        mock_sonarr_ready,
        monkeypatch,
        season_val,
        episode_val,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_series(term, season=None, episode=None, **kwargs):
            return {
                "ok": True,
                "status": "searched_existing",
                "already_existed": True,
                "series_id": 404,
                "title": term,
                "season": season,
                "episode": episode,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "EpisodeSearch"},
            }

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_series)

        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Doctor Who",
                "media_type": "show",
                "season": season_val,
                "episode": episode_val,
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "success"
        assert data["item"]["season"] == season_val
        assert data["item"]["episode"] == episode_val

    @pytest.mark.parametrize(
        "strange_media_type,should_route_sonarr",
        [
            ("series", True),
            ("show", True),
            ("movie", False),
            (None, False),
            ("anime", True),
            ("documentary", True),
        ],
    )
    def test_strange_media_types_routing_resilience(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        mock_sonarr_ready,
        monkeypatch,
        strange_media_type,
        should_route_sonarr,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        routed = {"radarr": False, "sonarr": False}

        async def fake_movie(*args, **kwargs):
            routed["radarr"] = True
            return {"ok": True, "title": "Test", "search_initiated": True, "already_existed": True}

        async def fake_series(*args, **kwargs):
            routed["sonarr"] = True
            return {"ok": True, "title": "Test", "search_initiated": True, "already_existed": True}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_series)

        payload = {"title": "Test Media"}
        if strange_media_type is not None:
            payload["media_type"] = strange_media_type

        resp = client.post("/api/requests/auto-search", json=payload)
        assert resp.status_code == 200
        if should_route_sonarr:
            assert routed["sonarr"] is True and routed["radarr"] is False
        else:
            assert routed["radarr"] is True and routed["sonarr"] is False

    @pytest.mark.parametrize(
        "adversarial_title",
        [
            "<script>alert('xss')</script>",
            "'; DROP TABLE requestaudit; --",
            "电影 🎬 Oppenheimer 🍿",
            "Το Μικρό Ψάρι (2014)",
            "الحياة حلوة",
            "A" * 4000,
        ],
    )
    def test_adversarial_title_strings_and_injections(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
        adversarial_title,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, **kwargs):
            return {
                "ok": True,
                "title": term,
                "year": 2024,
                "already_existed": False,
                "search_initiated": True,
                "command": {"name": "MoviesSearch"},
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": adversarial_title, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "success"

        with Session(engine) as s:
            audits = s.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
            assert any(a.title == adversarial_title for a in audits)


# ===========================================================================
# 4. CONCURRENCY AND RACE CONDITIONS
# ===========================================================================

class TestConcurrencyAndRaceConditions:
    """Stress tests high concurrent requests and race conditions on auto-search dispatches."""

    @pytest.mark.asyncio
    async def test_concurrent_auto_search_same_item(
        self,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        call_count = 0

        async def fake_movie(term, **kwargs):
            nonlocal call_count
            await asyncio.sleep(0.01)
            call_count += 1
            return {
                "ok": True,
                "status": "searched_existing",
                "already_existed": True,
                "movie_id": 500,
                "title": term,
                "year": 2024,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "MoviesSearch"},
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        concurrency = 15
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
            async_client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

            async def send_req():
                return await async_client.post(
                    "/api/requests/auto-search",
                    json={"title": "Concurrent Blockbuster", "media_type": "movie", "year": 2024},
                )

            responses = await asyncio.gather(*(send_req() for _ in range(concurrency)))

        for r in responses:
            assert r.status_code == 200
            data = r.json()
            assert data["status"] == "success"
            assert data["command_name"] == "MoviesSearch"
            assert data["monitored"] is True

        assert call_count == concurrency

    @pytest.mark.asyncio
    async def test_concurrent_auto_search_updates_same_request_id_without_corruption(
        self,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        monkeypatch,
    ):
        initial_audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Shared Request Film",
            external_id="rk-shared",
            backend="pulsarr",
            result="submitted",
        )
        db.add(initial_audit)
        db.commit()
        db.refresh(initial_audit)
        shared_id = initial_audit.id

        async def fake_movie(term, **kwargs):
            await asyncio.sleep(0.01)
            return {
                "ok": True,
                "title": term,
                "year": 2025,
                "has_file": False,
                "already_existed": True,
                "search_initiated": True,
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        concurrency = 10
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
            async_client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

            async def send_req():
                return await async_client.post(
                    "/api/requests/auto-search",
                    json={
                        "title": "Shared Request Film",
                        "media_type": "movie",
                        "year": 2025,
                        "request_id": shared_id,
                    },
                )

            responses = await asyncio.gather(*(send_req() for _ in range(concurrency)))

        for r in responses:
            assert r.status_code == 200

        with Session(engine) as s:
            audits = s.exec(
                select(RequestAudit).where(RequestAudit.user_id == test_user.id, RequestAudit.title == "Shared Request Film")
            ).all()
            assert len(audits) == 1
            assert audits[0].id == shared_id

    @pytest.mark.asyncio
    async def test_cache_clear_under_concurrent_me_and_auto_search(
        self,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        async def fake_library():
            return [{"id": 1, "title": "Cache Test Movie", "year": 2020, "monitored": True}]

        async def fake_movie(term, **kwargs):
            return {"ok": True, "title": term, "already_existed": True, "search_initiated": True}

        monkeypatch.setattr(radarr, "get_library_movies", fake_library)
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
            async_client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

            async def read_task():
                return await async_client.get("/api/requests/me")

            async def write_task():
                return await async_client.post(
                    "/api/requests/auto-search",
                    json={"title": "Cache Test Movie", "media_type": "movie"},
                )

            tasks = [read_task() for _ in range(10)] + [write_task() for _ in range(5)]
            responses = await asyncio.gather(*tasks)

        for r in responses:
            assert r.status_code == 200


# ===========================================================================
# 5. SECURITY & IDOR ISOLATION
# ===========================================================================

class TestSecurityAndIDORProtection:
    """Challenge multi-user boundaries, unauthorized mutation attempts, and unauthenticated access."""

    def test_unauthenticated_auto_search_returns_401(self, client: TestClient):
        resp = client.post("/api/requests/auto-search", json={"title": "Forbidden Movie"})
        assert resp.status_code == 401

    def test_unauthenticated_requests_me_returns_401(self, client: TestClient):
        resp = client.get("/api/requests/me")
        assert resp.status_code == 401

    def test_idor_protection_user_b_cannot_overwrite_user_a_request(
        self,
        client: TestClient,
        test_user: User,
        second_user: User,
        db: Session,
        mock_radarr_ready,
        monkeypatch,
    ):
        audit_a = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="User A Private Request",
            external_id="rk-private-a",
            backend="pulsarr",
            result="submitted",
        )
        db.add(audit_a)
        db.commit()
        db.refresh(audit_a)
        target_id = audit_a.id

        async def fake_movie(term, **kwargs):
            return {
                "ok": True,
                "title": term,
                "year": 2024,
                "already_existed": True,
                "search_initiated": True,
                "has_file": False,
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        client.cookies.set(COOKIE_NAME, issue_session(second_user.id))
        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "User A Private Request",
                "media_type": "movie",
                "request_id": target_id,
            },
        )
        assert resp.status_code == 200

        with Session(engine) as s:
            refreshed_a = s.get(RequestAudit, target_id)
            assert refreshed_a is not None
            assert refreshed_a.user_id == test_user.id
            assert refreshed_a.result == "submitted"

            audits_b = s.exec(select(RequestAudit).where(RequestAudit.user_id == second_user.id)).all()
            assert len(audits_b) >= 1
            assert audits_b[-1].id != target_id


# ===========================================================================
# 6. UPSTREAM SERVICE OUTAGES & FAULT INJECTION
# ===========================================================================

class TestFaultInjectionAndResilience:
    """Stress tests upstream daemon crashes, timeouts, unconfigured states, and database rollbacks."""

    def test_radarr_unconfigured_returns_503(self, client: TestClient, test_user: User, monkeypatch):
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"title": "No Radarr", "media_type": "movie"})
        assert resp.status_code == 503
        assert "not configured" in resp.json()["detail"].lower()

    def test_sonarr_unconfigured_returns_503(self, client: TestClient, test_user: User, monkeypatch):
        monkeypatch.setattr(sonarr, "base_url", None)
        monkeypatch.setattr(sonarr, "api_key", None)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"title": "No Sonarr", "media_type": "show"})
        assert resp.status_code == 503
        assert "not configured" in resp.json()["detail"].lower()

    def test_radarr_connection_refused_returns_502(self, client: TestClient, test_user: User, mock_radarr_ready, monkeypatch):
        async def fake_movie(term, **kwargs):
            raise httpx.ConnectError("Connection refused by Radarr daemon at 7878")

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"title": "Refused Film", "media_type": "movie"})
        assert resp.status_code == 502
        assert "auto search failed" in resp.json()["detail"].lower()

    def test_sonarr_read_timeout_returns_502(self, client: TestClient, test_user: User, mock_sonarr_ready, monkeypatch):
        async def fake_series(term, **kwargs):
            raise httpx.ReadTimeout("Read timed out on Sonarr lookup after 10.0s")

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_series)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"title": "Timeout Series", "media_type": "show"})
        assert resp.status_code == 502
        assert "auto search failed" in resp.json()["detail"].lower()

    def test_upstream_http_500_fault_returns_502(self, client: TestClient, test_user: User, mock_radarr_ready, monkeypatch):
        async def fake_movie(term, **kwargs):
            raise IntegrationError("radarr", "Internal Server Error 500 from Radarr core")

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.post("/api/requests/auto-search", json={"title": "Internal Error", "media_type": "movie"})
        assert resp.status_code == 502
        assert "auto search failed" in resp.json()["detail"].lower()

    def test_db_commit_failure_safely_rolls_back_and_returns_502(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def fake_movie(term, **kwargs):
            return {
                "ok": True,
                "title": term,
                "already_existed": True,
                "search_initiated": True,
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        def faulty_commit(self):
            raise RuntimeError("Database locked by another transaction")

        monkeypatch.setattr(Session, "commit", faulty_commit)

        resp = client.post("/api/requests/auto-search", json={"title": "Lock Film", "media_type": "movie"})
        assert resp.status_code == 502
        assert "database error" in resp.json()["detail"].lower()

    def test_requests_me_resilient_to_complete_arr_outage(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        mock_sonarr_ready,
        monkeypatch,
    ):
        audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Surviving Film",
            result="submitted",
        )
        db.add(audit)
        db.commit()

        async def broken_radarr():
            raise IntegrationError("radarr", "Radarr is down")

        async def broken_sonarr():
            raise IntegrationError("sonarr", "Sonarr is down")

        async def broken_plex(*args, **kwargs):
            raise IntegrationError("plex", "Plex is down")

        monkeypatch.setattr(radarr, "get_library_movies", broken_radarr)
        monkeypatch.setattr(sonarr, "get_library_series", broken_sonarr)
        monkeypatch.setattr(plex_discover, "get_watchlist", broken_plex)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json()["requests"]
        assert len(items) >= 1
        assert items[0]["title"] == "Surviving Film"
        assert items[0]["monitored"] is None


# ===========================================================================
# 7. TAGGING AND STATE TRANSITION INVARIANTS
# ===========================================================================

class TestTaggingAndPreSyncInvariants:
    """Verify searchable anime/non-anime tagging, zero user-tag writes, and watchlist-only policy."""

    def test_kickstart_updates_monitored_and_searchable_tag_without_writing_user_tag(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        monkeypatch,
    ):
        db.add(RequestAudit(user_id=test_user.id, media_type="movie", title="Blade Runner", backend="pulsarr", result="submitted"))
        db.commit()
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        updated_movie = {}

        async def fake_lookup(term):
            return [{"title": "Blade Runner", "year": 1982, "tmdbId": 78}]

        async def fake_get_by_id(tmdb_id):
            return {
                "id": 10,
                "title": "Blade Runner",
                "year": 1982,
                "tmdbId": 78,
                "genres": ["Science Fiction"],
                "monitored": False,
                "tags": [],
            }

        async def fake_put(path, json=None):
            nonlocal updated_movie
            updated_movie = json or {}
            return updated_movie

        async def fake_tags():
            return [
                {"id": 15, "label": f"pulsarr-{test_user.username}"},
                {"id": 90, "label": "non-anime"},
            ]

        async def fake_cmd(movie_ids):
            return {"name": "MoviesSearch", "id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = client.post("/api/requests/auto-search", json={"title": "Blade Runner", "media_type": "movie"})
        assert resp.status_code == 200
        assert updated_movie.get("monitored") is True
        assert 90 in (updated_movie.get("tags") or [])
        assert 15 not in (updated_movie.get("tags") or [])

    @pytest.mark.asyncio
    async def test_presync_refused_on_auto_search_and_allow_add_uses_searchable_tag_only(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        created_movie = {}

        async def fake_lookup(term):
            return [{"title": "Future Dune", "year": 2026, "tmdbId": 99999, "titleSlug": "future-dune"}]

        async def fake_get_by_id(tmdb_id):
            return None

        async def fake_profiles():
            return [{"id": 1}]

        async def fake_roots():
            return [{"path": "/data/movies"}]

        async def fake_tags():
            return [
                {"id": 18, "label": f"pulsarr-{test_user.username}"},
                {"id": 91, "label": "non-anime"},
            ]

        async def fake_post(path, json=None):
            nonlocal created_movie
            created_movie = json or {}
            return {"id": 888, **(json or {})}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "get_quality_profiles", fake_profiles)
        monkeypatch.setattr(radarr, "get_root_folders", fake_roots)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "post", fake_post)

        resp = client.post("/api/requests/auto-search", json={"title": "Future Dune", "media_type": "movie"})
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert created_movie == {}

        internal = await radarr.add_or_search_movie(
            term="Future Dune", username=test_user.username, allow_add=True
        )
        assert internal["ok"] is True
        assert created_movie.get("monitored") is True
        assert 91 in (created_movie.get("tags") or [])
        assert 18 not in (created_movie.get("tags") or [])
        assert created_movie.get("addOptions", {}).get("searchForMovie") is True

    def test_sonarr_kickstart_existing_series_unmonitored_season_promoted_and_searchable_tagged(
        self,
        client: TestClient,
        test_user: User,
        mock_sonarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        updated_series = {}

        async def fake_lookup(term):
            return [{"title": "Severance", "year": 2022, "tvdbId": 1234}]

        async def fake_get_by_id(tvdb_id):
            return {
                "id": 55,
                "title": "Severance",
                "year": 2022,
                "tvdbId": 1234,
                "seriesType": "standard",
                "monitored": True,
                "tags": [],
                "seasons": [{"seasonNumber": 1, "monitored": True}, {"seasonNumber": 2, "monitored": False}],
            }

        async def fake_put(path, json=None):
            nonlocal updated_series
            updated_series = json or {}
            return updated_series

        async def fake_tags():
            return [
                {"id": 33, "label": f"pulsarr-{test_user.username}"},
                {"id": 92, "label": "non-anime"},
            ]

        async def fake_cmd(series_id, season_number):
            return {"name": "SeasonSearch", "id": 10}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "put", fake_put)
        monkeypatch.setattr(sonarr, "get_tags", fake_tags)
        monkeypatch.setattr(sonarr, "search_season", fake_cmd)

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Severance", "media_type": "show", "season": 2},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["command_name"] == "SeasonSearch"
        assert 92 in (updated_series.get("tags") or [])
        assert 33 not in (updated_series.get("tags") or [])
        s2 = next(s for s in updated_series.get("seasons", []) if s.get("seasonNumber") == 2)
        assert s2.get("monitored") is True

    @pytest.mark.asyncio
    async def test_sonarr_presync_refused_on_auto_search_and_allow_add_uses_searchable_tag(
        self,
        client: TestClient,
        test_user: User,
        mock_sonarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        created_series = {}

        async def fake_lookup(term):
            return [{
                "title": "New TV Drama",
                "year": 2025,
                "tvdbId": 54321,
                "titleSlug": "new-tv-drama",
                "seasons": [{"seasonNumber": 1, "monitored": True}],
            }]

        async def fake_get_by_id(tvdb_id):
            return None

        async def fake_profiles():
            return [{"id": 1}]

        async def fake_roots():
            return [{"path": "/data/tv"}]

        async def fake_tags():
            return [
                {"id": 44, "label": f"pulsarr-{test_user.username}"},
                {"id": 93, "label": "non-anime"},
            ]

        async def fake_post(path, json=None):
            nonlocal created_series
            created_series = json or {}
            return {"id": 777, **(json or {})}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "get_quality_profiles", fake_profiles)
        monkeypatch.setattr(sonarr, "get_root_folders", fake_roots)
        monkeypatch.setattr(sonarr, "get_tags", fake_tags)
        monkeypatch.setattr(sonarr, "post", fake_post)

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "New TV Drama", "media_type": "show"},
        )
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert created_series == {}

        internal = await sonarr.add_or_search_series(
            term="New TV Drama", username=test_user.username, allow_add=True
        )
        assert internal["ok"] is True
        assert created_series.get("monitored") is True
        assert 93 in (created_series.get("tags") or [])
        assert 44 not in (created_series.get("tags") or [])
        assert created_series.get("addOptions", {}).get("searchForMissingEpisodes") is True

    def test_auto_search_swallows_watchlist_sync_error_gracefully(
        self,
        client: TestClient,
        test_user: User,
        mock_radarr_ready,
        monkeypatch,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        async def broken_watchlist(*args, **kwargs):
            raise IntegrationError("plex_discover", "Plex Discover network timeout")

        async def fake_movie(term, **kwargs):
            return {"ok": True, "title": term, "already_existed": True, "search_initiated": True}

        monkeypatch.setattr(plex_discover, "add_to_watchlist", broken_watchlist)
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Watchlist Fail Movie", "rating_key": "rk-wl-fail", "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "success"

    def test_requests_me_queue_user_tag_isolation_between_viewer_and_other_users(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        monkeypatch,
    ):
        audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Tagged Queue Film",
            result="submitted",
        )
        db.add(audit)
        db.commit()

        async def fake_queue():
            return [
                {
                    "title": "Tagged Queue Film",
                    "movie": {"title": "Tagged Queue Film", "tags": [10]},
                    "status": "downloading",
                    "size": 1000,
                    "sizeleft": 500,
                },
                {
                    "title": "Other User Queue Film",
                    "movie": {"title": "Other User Queue Film", "tags": [20]},
                    "status": "downloading",
                    "size": 1000,
                    "sizeleft": 100,
                },
            ]

        async def fake_tag_id(username):
            return 10 if username == test_user.username else 20

        monkeypatch.setattr(radarr, "get_queue", fake_queue)
        monkeypatch.setattr(radarr, "get_tag_id_for_user", fake_tag_id)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        resp = client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json()["requests"]
        titles = [i["title"] for i in items]
        assert "Tagged Queue Film" in titles
        assert "Other User Queue Film" not in titles


# ===========================================================================
# 8. AVAILABILITY CACHE INVALIDATION LIFECYCLE
# ===========================================================================

class TestAvailabilityCacheLifecycle:
    """Verify that auto-search triggers cache invalidation so /api/requests/me immediately updates."""

    def test_auto_search_clears_availability_index_cache(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        mock_radarr_ready,
        monkeypatch,
    ):
        audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Dynamic Sync Movie",
            result="submitted",
        )
        db.add(audit)
        db.commit()

        library_state = [{"id": 1, "title": "Dynamic Sync Movie", "year": 2024, "monitored": False}]

        async def fake_lib():
            return list(library_state)

        monkeypatch.setattr(radarr, "get_library_movies", fake_lib)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

        # 1. First call to /me populates the availability cache
        resp1 = client.get("/api/requests/me")
        assert resp1.status_code == 200
        item1 = next(i for i in resp1.json()["requests"] if i["title"] == "Dynamic Sync Movie")
        assert item1["monitored"] is False

        # 2. Simulate external update in library
        library_state[0]["monitored"] = True

        async def fake_auto_search(term, **kwargs):
            return {
                "ok": True,
                "title": term,
                "already_existed": True,
                "search_initiated": True,
                "has_file": False,
            }

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_auto_search)

        resp_kick = client.post(
            "/api/requests/auto-search",
            json={"title": "Dynamic Sync Movie", "media_type": "movie"},
        )
        assert resp_kick.status_code == 200

        # 3. Subsequent call to /me must immediately reflect monitored: True
        resp2 = client.get("/api/requests/me")
        assert resp2.status_code == 200
        item2 = next(i for i in resp2.json()["requests"] if i["title"] == "Dynamic Sync Movie")
        assert item2["monitored"] is True


# ===========================================================================
# 5. Zero User Tag POSTs, Case-Insensitive Read-Only Lookup & Category Tags
# ===========================================================================

class TestPulsarrUsernameTagUniquenessAndResilience:
    @respx.mock
    def test_tag_user_tag_never_created_via_post_and_resolves_read_only(
        self, authed_client: TestClient, mock_radarr_configured, test_user: User
    ):
        """Kickstart/auto-search never creates pulsarr-* tags; read-only tag lookup handles both formats."""
        import asyncio
        from app.integrations.arr import radarr

        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Arrival", "year": 2016, "tmdbId": 329865}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[
                {"id": 91, "label": "pulsarr-nikos"},
                {"id": 99, "label": "pulsarr-user-nikos"},
            ]
        )
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(
            status_code=201, json={"id": 100, "label": "pulsarr-nikos"}
        )
        movie_post = respx.post("http://radarr.test:7878/api/v3/movie").respond(
            status_code=201, json={"id": 701, "title": "Arrival", "year": 2016, "tmdbId": 329865}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Arrival", "tmdb_id": 329865, "media_type": "movie"},
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert tag_post.called is False
        assert movie_post.called is False

        preferred = asyncio.run(radarr.get_or_create_user_tag("nikos"))
        both = asyncio.run(radarr.get_user_tag_ids("nikos"))
        assert preferred == 99
        assert both == {91, 99}
        assert tag_post.called is False

    @respx.mock
    def test_tag_searchable_category_no_duplicates_on_existing_movie_already_tagged(
        self, authed_client: TestClient, mock_radarr_configured
    ):
        """When existing movie already has non-anime category tag, kickstart does NOT duplicate or PUT unnecessarily."""
        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 702, "title": "Arrival", "tmdbId": 329865, "monitored": True, "genres": ["Sci-Fi"], "tags": [99]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[
                {"id": 98, "label": "anime"},
                {"id": 99, "label": "non-anime"},
            ]
        )
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(status_code=201, json={"id": 100})
        put_movie = respx.put("http://radarr.test:7878/api/v3/movie/702").respond(
            json={"id": 702, "title": "Arrival", "tags": [99]}
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Arrival", "tmdb_id": 329865, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert tag_post.called is False
        if put_movie.called:
            put_req = json.loads(put_movie.calls.last.request.read().decode())
            assert put_req["tags"] == [99]

    @respx.mock
    def test_tag_searchable_category_appends_without_duplicates_to_existing_tags(
        self, authed_client: TestClient, mock_radarr_configured
    ):
        """When movie has existing tags [10, 20], category tag [99] (non-anime) is appended uniquely."""
        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 703, "title": "Arrival", "tmdbId": 329865, "monitored": True, "genres": ["Drama"], "tags": [10, 20]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[
                {"id": 98, "label": "anime"},
                {"id": 99, "label": "non-anime"},
            ]
        )
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(status_code=201, json={"id": 101})
        put_movie = respx.put("http://radarr.test:7878/api/v3/movie/703").respond(
            json={"id": 703, "title": "Arrival", "tags": [10, 20, 99]}
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Arrival", "tmdb_id": 329865, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert tag_post.called is False
        assert put_movie.called
        put_req = json.loads(put_movie.calls.last.request.read().decode())
        assert set(put_req["tags"]) == {10, 20, 99}
        assert len(put_req["tags"]) == 3

    @respx.mock
    def test_tag_case_insensitivity_and_whitespace_normalization(
        self, client: TestClient, db: Session, mock_radarr_configured
    ):
        """Usernames with mixed case and whitespace resolve case-insensitively without POST /api/v3/tag."""
        import asyncio
        from app.integrations.arr import radarr

        user = User(
            plex_uuid="uuid-upper-user",
            plex_user_id="puid-upper-user",
            username="  Nikos_Papadopoulos  ",
            plex_token_encrypted=encrypt_token("tok-upper"),
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        client.cookies.set(COOKIE_NAME, issue_session(user.id))

        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 704, "title": "Dune", "tmdbId": 438631, "monitored": True, "tags": [88]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[
                {"id": 88, "label": "Pulsarr-Nikos_Papadopoulos"},
                {"id": 89, "label": "Pulsarr-User-Nikos_Papadopoulos"},
            ]
        )
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(
            status_code=201, json={"id": 90, "label": "pulsarr-nikos_papadopoulos"}
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Dune", "tmdb_id": 438631, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert not tag_post.called

        assert asyncio.run(radarr.get_user_tag_ids("  Nikos_Papadopoulos  ")) == {88, 89}
        assert asyncio.run(radarr.get_or_create_user_tag("NIKOS_PAPADOPOULOS")) == 89
        assert not tag_post.called

    @respx.mock
    def test_tag_idempotency_never_calls_create_tag_even_when_missing(
        self, authed_client: TestClient, mock_radarr_configured
    ):
        """Even when no user tag or category tag exists in /api/v3/tag, POST /api/v3/tag is NEVER issued."""
        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 705, "title": "Dune", "tmdbId": 438631, "monitored": True, "tags": []}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
        tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(
            status_code=201, json={"id": 100, "label": "pulsarr-nikos"}
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Dune", "tmdb_id": 438631, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert tag_post.called is False

    @respx.mock
    def test_tag_lookup_failure_does_not_abort_internal_allow_add_movie_creation(
        self, mock_radarr_configured
    ):
        """When GET /api/v3/tag fails with HTTP 500 during allow_add=True creation, movie creation succeeds."""
        import asyncio
        from app.integrations.arr import radarr

        respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
        respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
            json=[{"title": "Tenet", "year": 2020, "tmdbId": 577922, "genres": ["Action"]}]
        )
        respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/movies"}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            status_code=500, json={"message": "Internal tag database error"}
        )
        movie_post = respx.post("http://radarr.test:7878/api/v3/movie").respond(
            status_code=201, json={"id": 706, "title": "Tenet", "year": 2020, "tmdbId": 577922}
        )

        data = asyncio.run(
            radarr.add_or_search_movie(
                term="Tenet",
                tmdb_id=577922,
                username="nikos",
                allow_add=True,
            )
        )
        assert data["ok"] is True
        assert data["status"] == "added_and_searched"
        assert data["already_existed"] is False
        assert data["search_initiated"] is True

        movie_req = json.loads(movie_post.calls.last.request.read().decode())
        assert movie_req["tags"] == []

    @respx.mock
    def test_tag_lookup_failure_does_not_abort_existing_movie_search(
        self, authed_client: TestClient, test_user: User, db: Session, mock_radarr_configured
    ):
        """When GET /api/v3/tag fails for existing movie, monitored status and search command still dispatch."""
        db.add(RequestAudit(user_id=test_user.id, media_type="movie", title="Tenet", backend="pulsarr", result="submitted"))
        db.commit()
        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 707, "title": "Tenet", "tmdbId": 577922, "monitored": False, "tags": []}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(status_code=500)
        respx.put("http://radarr.test:7878/api/v3/movie/707").respond(
            json={"id": 707, "title": "Tenet", "monitored": True}
        )
        cmd_post = respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Tenet", "tmdb_id": 577922, "media_type": "movie"},
        )
        assert resp.status_code == 200
        assert cmd_post.called

    @respx.mock
    def test_sonarr_tag_searchable_anime_tag_applied_without_user_tag_post(
        self, authed_client: TestClient, mock_sonarr_configured
    ):
        """Sonarr existing series automatically receives matching searchable tag (anime) without user tag POST."""
        respx.get("http://sonarr.test:8989/api/v3/series").respond(
            json=[{
                "id": 801,
                "title": "Attack on Titan",
                "tvdbId": 267440,
                "monitored": True,
                "genres": ["Anime", "Action"],
                "tags": [1],
            }]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[
                {"id": 1, "label": "generic-tag"},
                {"id": 2, "label": "anime"},
                {"id": 3, "label": "non-anime"},
                {"id": 4, "label": "pulsarr-user-nikos"},
            ]
        )
        tag_post = respx.post("http://sonarr.test:8989/api/v3/tag").respond(
            status_code=201, json={"id": 5, "label": "pulsarr-nikos"}
        )
        put_series = respx.put("http://sonarr.test:8989/api/v3/series/801").respond(
            json={"id": 801, "title": "Attack on Titan", "tags": [1, 2]}
        )
        respx.post("http://sonarr.test:8989/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "SeriesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Attack on Titan", "tvdb_id": 267440, "media_type": "show"},
        )
        assert resp.status_code == 200
        assert tag_post.called is False
        assert put_series.called
        put_req = json.loads(put_series.calls.last.request.read().decode())
        assert set(put_req["tags"]) == {1, 2}


# ===========================================================================
# 6. Sonarr Watchlist-Only Refusal & Internal allow_add=True Path Coverage
# ===========================================================================

class TestSonarrPreSyncCreationAndFailureModes:
    @respx.mock
    def test_sonarr_auto_search_unsynced_series_returns_watchlist_only(
        self, authed_client: TestClient, mock_sonarr_ready, db: Session, test_user: User
    ):
        """When series is absent in Sonarr, /api/requests/auto-search refuses creation with status='watchlist_only'."""
        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{
                "title": "Severance",
                "year": 2022,
                "tvdbId": 360893,
                "titleSlug": "severance-360893",
                "seasons": [{"seasonNumber": 1, "monitored": True}],
            }]
        )
        series_route = respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201, json={"id": 601, "title": "Severance"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={
                "title": "Severance",
                "tvdb_id": 360893,
                "year": 2022,
                "media_type": "show",
                "search_now": True,
            },
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["ok"] is False
        assert data["status"] == "watchlist_only"
        assert data["created_new"] is False
        assert data["command_sent"] is False
        assert series_route.called is False

        db.expire_all()
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
        assert audits == []

    @respx.mock
    def test_sonarr_allow_add_series_level_success(
        self, mock_sonarr_ready
    ):
        """With explicit allow_add=True, sonarr.add_or_search_series creates series with non-anime tag & search."""
        import asyncio
        from app.integrations.arr import sonarr

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{
                "title": "Severance",
                "year": 2022,
                "tvdbId": 360893,
                "titleSlug": "severance-360893",
                "genres": ["Drama", "Sci-Fi"],
                "seasons": [{"seasonNumber": 1, "monitored": True}],
            }]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 2, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/tv"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[
                {"id": 88, "label": "non-anime"},
                {"id": 89, "label": "anime"},
                {"id": 99, "label": "pulsarr-user-nikos"},
            ]
        )
        tag_post = respx.post("http://sonarr.test:8989/api/v3/tag").respond(status_code=201, json={"id": 100})
        series_route = respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201,
            json={
                "id": 601,
                "title": "Severance",
                "year": 2022,
                "tvdbId": 360893,
                "monitored": True,
                "tags": [88],
            },
        )

        data = asyncio.run(
            sonarr.add_or_search_series(
                term="Severance",
                tvdb_id=360893,
                year=2022,
                username="nikos",
                search_now=True,
                allow_add=True,
            )
        )
        assert data["ok"] is True
        assert data["status"] == "added_and_searched"
        assert data["already_existed"] is False
        assert data["search_initiated"] is True
        assert data["command"]["name"] == "SeriesSearch"
        assert tag_post.called is False

        assert series_route.called
        sent_body = json.loads(series_route.calls.last.request.read().decode())
        assert sent_body["addOptions"]["searchForMissingEpisodes"] is True
        assert sent_body["tags"] == [88]

    @respx.mock
    def test_sonarr_allow_add_season_level_success(
        self, mock_sonarr_ready
    ):
        """allow_add=True with specific season sets only target season monitored and sends SeasonSearch."""
        import asyncio
        from app.integrations.arr import sonarr

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{
                "title": "Severance",
                "year": 2022,
                "tvdbId": 360893,
                "titleSlug": "severance-360893",
                "seasons": [
                    {"seasonNumber": 1, "monitored": False},
                    {"seasonNumber": 2, "monitored": False},
                ],
            }]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/tv"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[{"id": 88, "label": "non-anime"}]
        )
        respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201,
            json={"id": 602, "title": "Severance", "year": 2022, "tvdbId": 360893},
        )
        cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
            status_code=201, json={"id": 10, "name": "SeasonSearch"}
        )

        data = asyncio.run(
            sonarr.add_or_search_series(
                term="Severance",
                tvdb_id=360893,
                season=2,
                username="nikos",
                allow_add=True,
            )
        )
        assert data["command"]["name"] == "SeasonSearch"
        assert data["already_existed"] is False
        assert cmd_route.called
        cmd_body = json.loads(cmd_route.calls.last.request.read().decode())
        assert cmd_body["name"] == "SeasonSearch"
        assert cmd_body["seriesId"] == 602
        assert cmd_body["seasonNumber"] == 2

    @respx.mock
    def test_sonarr_allow_add_episode_level_success(
        self, mock_sonarr_ready
    ):
        """allow_add=True for episode targets specific episodeId via EpisodeSearch."""
        import asyncio
        from app.integrations.arr import sonarr

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{"title": "Severance", "year": 2022, "tvdbId": 360893, "seasons": [{"seasonNumber": 1}]}]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/tv"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[{"id": 88, "label": "non-anime"}]
        )
        respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201, json={"id": 603, "title": "Severance", "year": 2022, "tvdbId": 360893}
        )
        respx.get("http://sonarr.test:8989/api/v3/episode").respond(
            json=[
                {"id": 901, "seasonNumber": 1, "episodeNumber": 1, "monitored": False},
                {"id": 902, "seasonNumber": 1, "episodeNumber": 2, "monitored": False},
            ]
        )
        cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
            status_code=201, json={"id": 11, "name": "EpisodeSearch"}
        )

        data = asyncio.run(
            sonarr.add_or_search_series(
                term="Severance",
                tvdb_id=360893,
                season=1,
                episode=2,
                username="nikos",
                allow_add=True,
            )
        )
        assert data["command"]["name"] == "EpisodeSearch"
        assert data["already_existed"] is False
        cmd_body = json.loads(cmd_route.calls.last.request.read().decode())
        assert cmd_body["name"] == "EpisodeSearch"
        assert cmd_body["episodeIds"] == [902]

    @respx.mock
    def test_sonarr_allow_add_episode_fallback_when_episodes_not_ready(
        self, mock_sonarr_ready
    ):
        """If Sonarr hasn't populated episode list yet under allow_add=True, falls back safely to SeasonSearch."""
        import asyncio
        from app.integrations.arr import sonarr

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{"title": "Severance", "year": 2022, "tvdbId": 360893, "seasons": [{"seasonNumber": 1}]}]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/tv"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[{"id": 88, "label": "non-anime"}]
        )
        respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201, json={"id": 604, "title": "Severance", "year": 2022, "tvdbId": 360893}
        )
        respx.get("http://sonarr.test:8989/api/v3/episode").respond(json=[])
        respx.post("http://sonarr.test:8989/api/v3/command").respond(
            status_code=201, json={"id": 12, "name": "SeasonSearch"}
        )

        data = asyncio.run(
            sonarr.add_or_search_series(
                term="Severance",
                tvdb_id=360893,
                season=1,
                episode=99,
                username="nikos",
                allow_add=True,
            )
        )
        assert data["command"]["name"] == "SeasonSearch"
        assert data["already_existed"] is False

    @respx.mock
    def test_sonarr_allow_add_episode_fallback_to_series_when_no_season(
        self, mock_sonarr_ready
    ):
        """If episode specified but season omitted and episode not found under allow_add=True, falls back to SeriesSearch."""
        import asyncio
        from app.integrations.arr import sonarr

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{"title": "Severance", "year": 2022, "tvdbId": 360893}]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(
            json=[{"id": 1, "path": "/data/tv"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/tag").respond(
            json=[{"id": 88, "label": "non-anime"}]
        )
        respx.post("http://sonarr.test:8989/api/v3/series").respond(
            status_code=201, json={"id": 605, "title": "Severance", "year": 2022, "tvdbId": 360893}
        )
        respx.get("http://sonarr.test:8989/api/v3/episode").respond(json=[])

        data = asyncio.run(
            sonarr.add_or_search_series(
                term="Severance",
                tvdb_id=360893,
                episode=1,
                username="nikos",
                allow_add=True,
            )
        )
        assert data["command"]["name"] == "SeriesSearch"
        assert data["already_existed"] is False

    @respx.mock
    def test_sonarr_presync_lookup_empty_returns_502(
        self, authed_client: TestClient, mock_sonarr_ready
    ):
        """When series lookup returns empty array, endpoint returns 502 with diagnostic detail."""
        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(json=[])

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "CompletelyUnknownShow", "media_type": "show"},
        )
        assert resp.status_code == 502
        body = resp.json()
        assert body["error_code"] == "title_not_found"
        assert "Sonarr" not in body["detail"]

    @respx.mock
    def test_sonarr_allow_add_no_quality_profiles_raises_integration_error(
        self, mock_sonarr_ready
    ):
        """When Sonarr quality profiles are missing under allow_add=True, raises IntegrationError."""
        import asyncio
        from app.integrations.arr import sonarr
        from app.integrations.base import IntegrationError

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{"title": "Loki", "year": 2021, "tvdbId": 365292}]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(json=[])

        with pytest.raises(IntegrationError, match="No quality profile configured."):
            asyncio.run(
                sonarr.add_or_search_series(
                    term="Loki",
                    tvdb_id=365292,
                    allow_add=True,
                )
            )

    @respx.mock
    def test_sonarr_allow_add_no_root_folders_raises_integration_error(
        self, mock_sonarr_ready
    ):
        """When Sonarr root folders are missing under allow_add=True, raises IntegrationError."""
        import asyncio
        from app.integrations.arr import sonarr
        from app.integrations.base import IntegrationError

        respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
        respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
            json=[{"title": "Loki", "year": 2021, "tvdbId": 365292}]
        )
        respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(
            json=[{"id": 1, "name": "Any"}]
        )
        respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(json=[])

        with pytest.raises(IntegrationError, match="No root folder configured."):
            asyncio.run(
                sonarr.add_or_search_series(
                    term="Loki",
                    tvdb_id=365292,
                    allow_add=True,
                )
            )


# ===========================================================================
# 7. Database Session Hygiene & Rollback Guarantees
# ===========================================================================

class TestDatabaseSessionHygieneAndRollback:
    @respx.mock
    def test_db_session_usable_and_clean_after_upstream_failure(
        self, authed_client: TestClient, mock_radarr_ready, db: Session, test_user: User
    ):
        """Failed auto-search (due to upstream drop) leaves DB session clean and usable for subsequent queries."""
        # 1. Trigger upstream failure
        respx.get("http://radarr.test:7878/api/v3/movie").mock(
            side_effect=httpx.ConnectError("Network dropped")
        )
        resp1 = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Failing Movie", "tmdb_id": 999, "media_type": "movie"},
        )
        assert resp1.status_code == 502

        # 2. Query /api/requests/me immediately after
        resp2 = authed_client.get("/api/requests/me")
        assert resp2.status_code == 200

        # 3. Direct DB session check: no orphan records created
        db.expire_all()
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
        assert len(audits) == 0

        # 4. Perform direct valid DB transaction to verify no PendingRollbackError
        new_audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Clean State Movie",
            backend="pulsarr",
            result="submitted",
        )
        db.add(new_audit)
        db.commit()
        db.refresh(new_audit)
        assert new_audit.id is not None

    @respx.mock
    def test_db_session_rollback_on_commit_failure_returns_502(
        self, authed_client: TestClient, mock_radarr_ready, db: Session, monkeypatch
    ):
        """Simulated DB commit exception is caught, rolled back, and returned as HTTP 502."""
        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 101, "title": "Good Movie", "tmdbId": 555, "monitored": True}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 42, "label": "pulsarr-nikos"}]
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        real_commit = Session.commit

        def failing_commit(session_self):
            raise RuntimeError("Simulated SQLite lock collision during commit")

        monkeypatch.setattr(Session, "commit", failing_commit)

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Good Movie", "tmdb_id": 555, "media_type": "movie"},
        )
        assert resp.status_code == 502
        assert "database error during request logging" in resp.json()["detail"]

        # Restore commit and verify session is usable
        monkeypatch.setattr(Session, "commit", real_commit)
        db.rollback()
        db.expire_all()
        assert db.exec(select(RequestAudit)).all() == []

    @respx.mock
    def test_existing_request_id_preserved_on_upstream_failure(
        self, authed_client: TestClient, mock_radarr_ready, db: Session, test_user: User
    ):
        """When kickstart with request_id fails upstream, existing audit record is preserved unmodified."""
        initial_audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Preserved Request",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"source": "watchlist"}),
        )
        db.add(initial_audit)
        db.commit()
        db.refresh(initial_audit)
        audit_id = initial_audit.id

        respx.get("http://radarr.test:7878/api/v3/movie").mock(
            side_effect=httpx.ConnectError("Daemon offline")
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={
                "title": "Preserved Request",
                "media_type": "movie",
                "request_id": audit_id,
            },
        )
        assert resp.status_code == 502

        # Verify initial audit record still intact
        db.expire_all()
        refreshed = db.get(RequestAudit, audit_id)
        assert refreshed is not None
        assert refreshed.result == "submitted"
        assert refreshed.backend == "pulsarr"
        assert json.loads(refreshed.detail)["source"] == "watchlist"

    @respx.mock
    def test_existing_request_id_updated_in_place_on_success(
        self, authed_client: TestClient, mock_radarr_ready, db: Session, test_user: User
    ):
        """Kickstart with request_id updates existing audit in-place without creating duplicate rows."""
        audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Inception",
            backend="pulsarr",
            result="submitted",
        )
        db.add(audit)
        db.commit()
        db.refresh(audit)
        audit_id = audit.id

        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 202, "title": "Inception", "tmdbId": 27205, "monitored": True, "hasFile": False, "tags": [42]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 42, "label": "pulsarr-nikos"}]
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={
                "title": "Inception",
                "tmdb_id": 27205,
                "media_type": "movie",
                "request_id": audit_id,
            },
        )
        assert resp.status_code == 200

        # Verify only 1 audit row exists in DB
        db.expire_all()
        all_audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
        assert len(all_audits) == 1
        updated = all_audits[0]
        assert updated.id == audit_id
        assert updated.backend == "pulsarr"
        assert updated.result == "submitted"
        assert updated.external_id is None

    @respx.mock
    def test_existing_request_id_updated_to_completed_when_has_file(
        self, authed_client: TestClient, mock_radarr_ready, db: Session, test_user: User
    ):
        """When existing movie has file completed, audit result updates to completed."""
        audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Completed Movie",
            backend="pulsarr",
            result="submitted",
        )
        db.add(audit)
        db.commit()
        db.refresh(audit)
        audit_id = audit.id

        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 203, "title": "Completed Movie", "tmdbId": 333, "monitored": True, "hasFile": True, "tags": [42]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 42, "label": "pulsarr-nikos"}]
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={
                "title": "Completed Movie",
                "tmdb_id": 333,
                "media_type": "movie",
                "request_id": audit_id,
            },
        )
        assert resp.status_code == 200
        assert resp.json()["has_file"] is True

        db.expire_all()
        refreshed = db.get(RequestAudit, audit_id)
        assert refreshed.result == "completed"

    @respx.mock
    def test_request_id_cross_user_isolation_cannot_hijack_other_user_audit(
        self,
        client: TestClient,
        mock_radarr_ready,
        db: Session,
        test_user: User,
        second_user: User,
    ):
        """User Bob passing Nikos's request_id cannot modify Nikos's audit; a separate audit is created for Bob."""
        client.cookies.set(COOKIE_NAME, issue_session(second_user.id))
        nikos_audit = RequestAudit(
            user_id=test_user.id,
            media_type="movie",
            title="Nikos Private Request",
            backend="pulsarr",
            result="submitted",
        )
        db.add(nikos_audit)
        db.commit()
        db.refresh(nikos_audit)
        nikos_audit_id = nikos_audit.id

        respx.get("http://radarr.test:7878/api/v3/movie").respond(
            json=[{"id": 204, "title": "Nikos Private Request", "tmdbId": 444, "monitored": True, "hasFile": False, "tags": [43]}]
        )
        respx.get("http://radarr.test:7878/api/v3/tag").respond(
            json=[{"id": 43, "label": "pulsarr-bob"}]
        )
        respx.post("http://radarr.test:7878/api/v3/command").respond(
            status_code=201, json={"id": 1, "name": "MoviesSearch"}
        )

        # Bob attempts auto-search with Nikos's request_id
        resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Nikos Private Request",
                "tmdb_id": 444,
                "media_type": "movie",
                "request_id": nikos_audit_id,
            },
        )
        assert resp.status_code == 200

        # Nikos's audit remains untouched
        db.expire_all()
        nikos_refreshed = db.get(RequestAudit, nikos_audit_id)
        assert nikos_refreshed.user_id == test_user.id
        assert nikos_refreshed.backend == "pulsarr"

        # Bob gets a newly created audit record
        bob_audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == second_user.id)).all()
        assert len(bob_audits) == 1
        assert bob_audits[0].id != nikos_audit_id
        assert bob_audits[0].user_id == second_user.id
        assert bob_audits[0].backend == "movie"
