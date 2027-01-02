"""Tests for Radarr and Sonarr direct add & auto-search features, API endpoints, and AI agent tools."""

import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.agent.handlers import (
    ToolContext,
    execute_download_media,
    prepare_download_media,
)
from app.agent.tools import TOOL_DECLARATIONS, tool_names
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.pulsarr import pulsarr
from app.models import RequestAudit, User
from app.security import COOKIE_NAME, issue_session


@pytest.fixture(autouse=True)
def hermetic_pulsarr(monkeypatch):
    """Never contact live Pulsarr in auto-search tests."""
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for meth in ("list_users", "get_quota_status", "get_pending_held_count", "get_user_watchlist", "get_approval_requests"):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


def stub_arr_lookup(monkeypatch, client, *, in_library: bool = False):
    """Make Radarr/Sonarr lookup return one candidate, optionally present in library."""
    async def lookup(term):
        return [{"title": term, "year": None, "tmdbId": 1, "tvdbId": 1}]

    async def get_ext(_external_id):
        if not in_library:
            return None
        return {
            "id": 1,
            "title": "Stubbed Title",
            "tmdbId": 1,
            "tvdbId": 1,
            "monitored": True,
            "hasFile": False,
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
                {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
            ],
            "tags": [],
        }

    monkeypatch.setattr(client, "lookup", lookup)
    monkeypatch.setattr(client, "get_by_external_id", get_ext)


async def download_media(ctx, **kwargs):
    """Prepare, then confirm, the way the chat card does. Returns the outcome."""
    prepared = await prepare_download_media(ctx, **kwargs)
    if "confirmation" not in prepared:
        return prepared
    return await execute_download_media(ctx, prepared["confirmation"])



@pytest.fixture
def mock_radarr(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-radarr-key")
    return radarr


@pytest.fixture
def mock_sonarr(monkeypatch):
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "fake-sonarr-key")
    return sonarr


# ---------------------------------------------------------------------------
# Radarr Integration Tests
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
@respx.mock
async def test_radarr_search_movies_command(mock_radarr):
    route = respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 42, "name": "MoviesSearch", "state": "queued"}
    )

    cmd = await mock_radarr.search_movies([101, 102])
    assert route.called
    req_body = route.calls.last.request.read().decode()
    assert '"name":"MoviesSearch"' in req_body or '"name": "MoviesSearch"' in req_body
    assert '"movieIds":[101,102]' in req_body or '"movieIds": [101, 102]' in req_body
    assert cmd["id"] == 42


@pytest.mark.asyncio
@respx.mock
async def test_radarr_add_new_movie(mock_radarr):
    # Mock lookup
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{
            "title": "Inception",
            "year": 2010,
            "tmdbId": 27205,
            "titleSlug": "inception-27205",
            "images": [{"coverType": "poster", "url": "http://img/inc.jpg"}],
        }]
    )
    # Mock get_by_external_id (not in library)
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
    # Mock root folders & quality profiles & tags (with searchable non-anime tag)
    respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(json=[{"path": "/data/media/movies"}])
    respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(json=[{"id": 1, "name": "HD-1080p"}])
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[{"id": 10, "label": "non-anime"}])
    # User tags must NEVER be created via POST /api/v3/tag
    tag_post_route = respx.post("http://radarr.test:7878/api/v3/tag").respond(status_code=201, json={"id": 7, "label": "pulsarr-john"})
    # Mock movie creation
    movie_route = respx.post("http://radarr.test:7878/api/v3/movie").respond(
        status_code=201, json={"id": 99, "title": "Inception", "year": 2010}
    )
    # Mock command trigger
    respx.post("http://radarr.test:7878/api/v3/command").respond(status_code=201, json={"id": 1})

    # Default allow_add=False refuses pre-sync creation
    refused = await mock_radarr.add_or_search_movie(term="Inception", search_now=True)
    assert refused["ok"] is False
    assert refused["not_in_library"] is True
    assert refused["already_existed"] is False
    assert refused["search_initiated"] is False
    assert not movie_route.called
    assert not tag_post_route.called

    # Explicit internal allow_add=True adds with searchable category tag only
    res = await mock_radarr.add_or_search_movie(
        term="Inception", search_now=True, allow_add=True
    )

    assert res["ok"] is True
    assert res["already_existed"] is False
    assert res["movie_id"] == 99
    assert res["search_initiated"] is True
    assert not tag_post_route.called

    posted = movie_route.calls.last.request.read().decode()
    assert "searchForMovie" in posted
    assert "/data/media/movies" in posted
    assert '"tags":[10]' in posted or '"tags": [10]' in posted


@pytest.mark.asyncio
@respx.mock
async def test_radarr_search_existing_movie(mock_radarr):
    # Mock lookup
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Inception", "year": 2010, "tmdbId": 27205}]
    )
    # Mock get_by_external_id (exists in library with id 55)
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{"id": 55, "title": "Inception", "year": 2010, "tmdbId": 27205, "tags": []}]
    )
    # Tag lookup & create
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[{"id": 5, "label": "pulsarr-john"}])
    # Mock movie update for tags
    respx.put("http://radarr.test:7878/api/v3/movie/55").respond(status_code=200, json={})
    # Mock command
    cmd_route = respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 333, "name": "MoviesSearch"}
    )

    res = await mock_radarr.add_or_search_movie(term="Inception", search_now=True)

    assert res["ok"] is True
    assert res["already_existed"] is True
    assert res["movie_id"] == 55
    assert cmd_route.called
    req_body = cmd_route.calls.last.request.read().decode()
    assert "55" in req_body


# ---------------------------------------------------------------------------
# Sonarr Integration Tests
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
@respx.mock
async def test_sonarr_search_commands(mock_sonarr):
    route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 1, "state": "queued"}
    )

    await mock_sonarr.search_series(10)
    assert '"name":"SeriesSearch"' in route.calls.last.request.read().decode() or '"name": "SeriesSearch"' in route.calls.last.request.read().decode()

    await mock_sonarr.search_season(10, 2)
    assert '"name":"SeasonSearch"' in route.calls.last.request.read().decode() or '"name": "SeasonSearch"' in route.calls.last.request.read().decode()

    await mock_sonarr.search_episodes([101, 102])
    assert '"name":"EpisodeSearch"' in route.calls.last.request.read().decode() or '"name": "EpisodeSearch"' in route.calls.last.request.read().decode()


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_add_new_series_with_season(mock_sonarr):
    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{
            "title": "Severance",
            "year": 2022,
            "tvdbId": 371980,
            "titleSlug": "severance",
            "seasons": [{"seasonNumber": 1, "monitored": True}, {"seasonNumber": 2, "monitored": True}],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
    respx.get("http://sonarr.test:8989/api/v3/rootfolder").respond(json=[{"path": "/data/media/tv"}])
    respx.get("http://sonarr.test:8989/api/v3/qualityprofile").respond(json=[{"id": 1, "name": "HD-1080p"}])
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[{"id": 2, "label": "pulsarr-john"}, {"id": 11, "label": "non-anime"}]
    )

    series_route = respx.post("http://sonarr.test:8989/api/v3/series").respond(
        status_code=201, json={"id": 44, "title": "Severance"}
    )
    cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 77}
    )

    # Default allow_add=False refuses pre-sync creation
    refused = await mock_sonarr.add_or_search_series(
        term="Severance", season=2, search_now=True
    )
    assert refused["ok"] is False
    assert refused["not_in_library"] is True
    assert not series_route.called

    # Explicit internal allow_add=True adds with category tag (never user tag)
    res = await mock_sonarr.add_or_search_series(
        term="Severance", season=2, search_now=True, allow_add=True
    )

    assert res["ok"] is True
    assert res["already_existed"] is False
    assert res["series_id"] == 44
    assert res["season"] == 2
    assert cmd_route.called
    cmd_body = cmd_route.calls.last.request.read().decode()
    assert "SeasonSearch" in cmd_body
    assert '"seasonNumber":2' in cmd_body or '"seasonNumber": 2' in cmd_body
    posted_series = series_route.calls.last.request.read().decode()
    assert '"tags":[11]' in posted_series or '"tags": [11]' in posted_series


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_search_existing_series_episode(mock_sonarr):
    # Lookup
    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Fallout", "tvdbId": 385552}]
    )
    # Exists in library
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{
            "id": 88,
            "title": "Fallout",
            "tvdbId": 385552,
            "seasons": [{"seasonNumber": 1, "monitored": True}],
            "tags": [],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    tag_post = respx.post("http://sonarr.test:8989/api/v3/tag").respond(json={"id": 3, "label": "pulsarr-user"})
    respx.put("http://sonarr.test:8989/api/v3/series/88").respond(json={})

    # Mock get_episodes
    respx.get("http://sonarr.test:8989/api/v3/episode").respond(
        json=[
            {"id": 1001, "seasonNumber": 1, "episodeNumber": 1, "monitored": True},
            {"id": 1004, "seasonNumber": 1, "episodeNumber": 4, "monitored": False},
        ]
    )
    respx.put("http://sonarr.test:8989/api/v3/episode/1004").respond(json={})
    cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 999}
    )

    res = await mock_sonarr.add_or_search_series(
        term="Fallout", season=1, episode=4, search_now=True
    )

    assert res["ok"] is True
    assert res["already_existed"] is True
    assert res["series_id"] == 88
    assert res["action"] == "searched_existing_episode"
    assert not tag_post.called
    assert cmd_route.called
    cmd_body = cmd_route.calls.last.request.read().decode()
    assert "EpisodeSearch" in cmd_body
    assert "1004" in cmd_body


# ---------------------------------------------------------------------------
# AI Agent Tool download_media Tests
# ---------------------------------------------------------------------------

def test_download_media_tool_is_declared(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    names = tool_names()
    assert "download_media" in names
    decl = next((t for t in TOOL_DECLARATIONS if t["name"] == "download_media"), None)
    assert decl is not None
    assert "title" in decl["parameters"]["required"]


@pytest.mark.asyncio
async def test_download_media_handler_movie(viewer: User, db: Session, monkeypatch):
    async def fake_add_or_search_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 1234,
            "title": "Gladiator II",
            "year": 2024,
            "search_initiated": True,
            "message": "Initiated search for Gladiator II",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_or_search_movie)
    stub_arr_lookup(monkeypatch, radarr, in_library=True)

    ctx = ToolContext(user=viewer, session=db)
    res = await download_media(ctx, title="Gladiator II", media_type="movie")

    assert res["ok"] is True
    assert res["service"] == "radarr"
    assert res["title"] == "Gladiator II"
    assert res["search_initiated"] is True

    # Audit record created
    audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == viewer.id)).first()
    assert audit is not None
    assert audit.title == "Gladiator II"
    assert audit.backend == "radarr"


@pytest.mark.asyncio
async def test_download_media_handler_refuses_not_in_library(viewer: User, db: Session, monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    stub_arr_lookup(monkeypatch, radarr, in_library=False)

    ctx = ToolContext(user=viewer, session=db)
    prepared = await prepare_download_media(ctx, title="Gladiator II", media_type="movie")

    assert "confirmation" not in prepared
    assert prepared["ok"] is False
    assert prepared["not_in_library"] is True


@pytest.mark.asyncio
async def test_download_media_handler_show(viewer: User, db: Session, monkeypatch):
    async def fake_add_or_search_series(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing_season",
            "already_existed": True,
            "series_id": 5678,
            "title": "Severance",
            "year": 2022,
            "season": 2,
            "search_initiated": True,
            "message": "Initiated search for season 2 of Severance",
        }

    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "fake-key")
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search_series)
    stub_arr_lookup(monkeypatch, sonarr, in_library=True)

    ctx = ToolContext(user=viewer, session=db)
    res = await download_media(ctx, title="Severance", media_type="show", season=2)

    assert res["ok"] is True
    assert res["service"] == "sonarr"
    assert res["already_existed"] is True
    assert res["season"] == 2


@pytest.mark.asyncio
async def test_download_media_unconfigured_error(viewer: User, db: Session, monkeypatch):
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)

    ctx = ToolContext(user=viewer, session=db)
    res = await download_media(ctx, title="Some Film", media_type="movie")
    assert res["ok"] is False
    assert "not configured" in res["error"]


# ---------------------------------------------------------------------------
# API Endpoint /api/requests/auto-search Tests
# ---------------------------------------------------------------------------

def test_endpoint_auto_search_movie(client: TestClient, viewer: User, monkeypatch):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "added_and_searched",
            "action": "added_and_searched",
            "already_existed": False,
            "movie_id": 4321,
            "title": "Dune",
            "year": 2021,
            "search_initiated": True,
            "message": "Added Dune to Radarr and initiated search.",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["action"] == "added_and_searched"
    assert data["item"]["title"] == "Dune"


def test_endpoint_auto_search_show(client: TestClient, viewer: User, monkeypatch):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_series(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing_season",
            "already_existed": True,
            "series_id": 9876,
            "title": "Severance",
            "year": 2022,
            "season": 2,
            "search_initiated": True,
            "message": "Initiated search for season 2 of Severance on Sonarr.",
        }

    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_series)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Severance", "media_type": "show", "season": 2},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["already_existed"] is True
    assert data["item"]["season"] == 2


def test_endpoint_auto_search_service_not_configured(client: TestClient, viewer: User, monkeypatch):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Inception", "media_type": "movie"},
    )
    assert resp.status_code == 503
    body = resp.json()
    assert body["error_code"] == "search_service_not_configured"
    assert "not configured" in body["detail"].lower()
    assert "Radarr" not in body["detail"]


@pytest.mark.asyncio
async def test_radarr_add_or_search_unconfigured_raises_integration_error():
    """Verify that unconfigured Radarr directly raises IntegrationError, not NameError."""
    orig_url = radarr.base_url
    orig_key = radarr.api_key
    try:
        radarr.base_url = None
        radarr.api_key = None
        with pytest.raises(IntegrationError) as exc_info:
            await radarr.add_or_search_movie("Inception")
        assert "not configured" in str(exc_info.value)
    finally:
        radarr.base_url = orig_url
        radarr.api_key = orig_key


@pytest.mark.asyncio
async def test_sonarr_add_or_search_unconfigured_raises_integration_error():
    """Verify that unconfigured Sonarr directly raises IntegrationError, not NameError."""
    orig_url = sonarr.base_url
    orig_key = sonarr.api_key
    try:
        sonarr.base_url = None
        sonarr.api_key = None
        with pytest.raises(IntegrationError) as exc_info:
            await sonarr.add_or_search_series("Severance")
        assert "not configured" in str(exc_info.value)
    finally:
        sonarr.base_url = orig_url
        sonarr.api_key = orig_key


@pytest.mark.asyncio
@respx.mock
async def test_radarr_movie_not_found_raises_integration_error(mock_radarr):
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(json=[])
    with pytest.raises(IntegrationError) as exc_info:
        await mock_radarr.add_or_search_movie("NonExistentMovie999")
    assert "Movie not found" in str(exc_info.value)


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_series_not_found_raises_integration_error(mock_sonarr):
    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(json=[])
    with pytest.raises(IntegrationError) as exc_info:
        await mock_sonarr.add_or_search_series("NonExistentSeries999")
    assert "Series not found" in str(exc_info.value)


@pytest.mark.asyncio
@respx.mock
async def test_radarr_year_matching_candidate(mock_radarr):
    """When lookup returns multiple candidates with different years, year matches accurately."""
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[
            {"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134},
            {"title": "Dune", "year": 2021, "tmdbId": 438631},
            {"title": "Dune", "year": 1984, "tmdbId": 841, "titleSlug": "dune-1984"},
        ]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
    respx.get("http://radarr.test:7878/api/v3/rootfolder").respond(json=[{"path": "/data/movies"}])
    respx.get("http://radarr.test:7878/api/v3/qualityprofile").respond(json=[{"id": 1}])
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])

    movie_route = respx.post("http://radarr.test:7878/api/v3/movie").respond(
        json={"id": 1984, "title": "Dune", "year": 1984, "tmdbId": 841}
    )

    res = await mock_radarr.add_or_search_movie("Dune", year=1984, allow_add=True)
    assert res["ok"] is True
    assert res["year"] == 1984
    assert res["tmdb_id"] == 841

    posted = movie_route.calls.last.request.read().decode()
    assert '"year":1984' in posted or '"year": 1984' in posted
    assert '"tmdbId":841' in posted or '"tmdbId": 841' in posted


@pytest.mark.asyncio
@respx.mock
async def test_radarr_existing_unmonitored_movie_is_updated_to_monitored(mock_radarr):
    """Existing unmonitored movie is set to monitored: True before search command."""
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Inception", "year": 2010, "tmdbId": 27205}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{"id": 77, "title": "Inception", "year": 2010, "tmdbId": 27205, "monitored": False, "hasFile": False}]
    )
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
    put_route = respx.put("http://radarr.test:7878/api/v3/movie/77").respond(json={})
    respx.post("http://radarr.test:7878/api/v3/command").respond(json={"id": 10})

    res = await mock_radarr.add_or_search_movie("Inception", search_now=True)
    assert res["ok"] is True
    assert res["has_file"] is False
    assert put_route.called
    put_body = put_route.calls.last.request.read().decode()
    assert '"monitored":true' in put_body or '"monitored": true' in put_body


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_existing_series_episode_search_without_season(mock_sonarr):
    """When season is omitted but episode is specified, Sonarr locates episode across seasons."""
    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Severance", "tvdbId": 371980}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{"id": 55, "title": "Severance", "tvdbId": 371980, "monitored": True, "statistics": {"episodeFileCount": 0}}]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    respx.get("http://sonarr.test:8989/api/v3/episode").respond(
        json=[
            {"id": 501, "seasonNumber": 1, "episodeNumber": 1, "monitored": True},
            {"id": 502, "seasonNumber": 1, "episodeNumber": 2, "monitored": True},
        ]
    )
    cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(json={"id": 7})

    res = await mock_sonarr.add_or_search_series("Severance", episode=2, search_now=True)
    assert res["ok"] is True
    assert res["has_file"] is False
    assert res["action"] == "searched_existing_episode"
    assert cmd_route.called
    cmd_body = cmd_route.calls.last.request.read().decode()
    assert "EpisodeSearch" in cmd_body
    assert "502" in cmd_body


def test_endpoint_auto_search_has_file_logic(client: TestClient, viewer: User, db: Session, monkeypatch):
    """Verify that when a movie already exists in Radarr without a file, audit result is 'submitted', not 'completed'."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_movie_no_file(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 99,
            "title": "Interstellar",
            "year": 2014,
            "has_file": False,
            "search_initiated": True,
            "message": "Initiated search for Interstellar.",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie_no_file)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Interstellar", "media_type": "movie", "year": 2014},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["has_file"] is False

    # Check audit record
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.user_id == viewer.id, RequestAudit.title == "Interstellar")
    ).first()
    assert audit is not None
    assert audit.result == "submitted"  # NOT falsely marked "completed"!


def test_endpoint_auto_search_sonarr_not_configured(client: TestClient, viewer: User, monkeypatch):
    """Verify that auto-search on a show returns 503 when Sonarr is unconfigured."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Severance", "media_type": "show"},
    )
    assert resp.status_code == 503
    body = resp.json()
    assert body["error_code"] == "search_service_not_configured"
    assert "not configured" in body["detail"].lower()
    assert "Sonarr" not in body["detail"]


def test_endpoint_auto_search_radarr_unreachable_returns_502(client: TestClient, viewer: User, monkeypatch):
    """Verify that network errors to Radarr are contained into a 502 with error details."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")

    async def fake_failing_movie(term, **kwargs):
        raise IntegrationError("radarr", "unreachable: [Errno 111] Connection refused")

    monkeypatch.setattr(radarr, "add_or_search_movie", fake_failing_movie)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Inception", "media_type": "movie"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "auto_search_failed"
    assert "connection refused" not in body["detail"].lower()
    assert "errno" not in body["detail"].lower()


def test_endpoint_auto_search_sonarr_timeout_returns_502(client: TestClient, viewer: User, monkeypatch):
    """Verify that timeout errors to Sonarr are contained into a 502 with error details."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")

    async def fake_timeout_series(term, **kwargs):
        raise IntegrationError("sonarr", "unreachable: The read operation timed out")

    monkeypatch.setattr(sonarr, "add_or_search_series", fake_timeout_series)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "The Bear", "media_type": "show"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "auto_search_failed"
    assert "timed out" not in body["detail"].lower()


def test_endpoint_auto_search_structured_contract_fields(client: TestClient, viewer: User, monkeypatch):
    """Verify all PROJECT.md and legacy contract fields on successful kickstart of an existing movie."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 100,
            "title": "Inception",
            "year": 2010,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "MoviesSearch", "id": 1},
            "message": "Movie is monitored and auto-search dispatched.",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Inception", "media_type": "movie", "year": 2010},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "success"
    assert data["created_new"] is False
    assert data["already_existed"] is True
    assert data["command_sent"] is True
    assert data["command_name"] == "MoviesSearch"
    assert data["monitored"] is True
    assert data["ok"] is True
    assert data["has_file"] is False
    assert data["item"]["title"] == "Inception"


def test_endpoint_auto_search_watchlist_only_contract_fields(client: TestClient, viewer: User, monkeypatch):
    """Verify contract fields when auto-search is called for an item not in Radarr/Sonarr."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_movie_not_in_lib(term, **kwargs):
        return {
            "ok": False,
            "not_in_library": True,
            "already_existed": False,
            "search_initiated": False,
            "title": "New Film",
            "year": 2025,
            "message": "Item is not in the server library yet.",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie_not_in_lib)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "New Film", "media_type": "movie", "year": 2025},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is False
    assert data["status"] == "watchlist_only"
    assert data["blocked_by_limit"] is False
    assert data["created_new"] is False
    assert data["already_existed"] is False
    assert data["command_sent"] is False
    assert data["monitored"] is False
    assert data["search_initiated"] is False


def test_endpoint_auto_search_updates_existing_request_id_audit(client: TestClient, viewer: User, db: Session, monkeypatch):
    """Verify that passing request_id updates existing RequestAudit record without creating a duplicate."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Pre-existing Movie",
        external_id="rk-pre",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)
    audit_id = audit.id

    async def fake_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 300,
            "title": "Pre-existing Movie",
            "year": 2020,
            "has_file": True,
            "search_initiated": True,
            "message": "Searched existing.",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

    resp = client.post(
        "/api/requests/auto-search",
        json={
            "title": "Pre-existing Movie",
            "media_type": "movie",
            "year": 2020,
            "request_id": audit_id,
        },
    )
    assert resp.status_code == 200
    db.expire_all()
    audits = db.exec(
        select(RequestAudit).where(RequestAudit.user_id == viewer.id, RequestAudit.title == "Pre-existing Movie")
    ).all()
    assert len(audits) == 1
    assert audits[0].id == audit_id
    assert audits[0].result == "completed"


def test_endpoint_auto_search_db_error_safely_contained(client: TestClient, viewer: User, monkeypatch):
    """Verify that a database error during audit logging is contained with a 502 rather than an unhandled 500."""
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def fake_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 400,
            "title": "DB Error Film",
            "year": 2022,
            "has_file": False,
            "search_initiated": True,
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie)

    def fake_commit(self):
        raise RuntimeError("Simulated database lock failure")

    monkeypatch.setattr(Session, "commit", fake_commit)

    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "DB Error Film", "media_type": "movie"},
    )
    assert resp.status_code == 502
    assert "database error" in resp.json()["detail"].lower()


@pytest.mark.asyncio
async def test_execute_download_media_incomplete_tv_show_saves_submitted_audit(
    viewer: User, db: Session, monkeypatch
):
    """execute_download_media uses is_complete (not has_file) for TV show RequestAudit.result."""
    async def fake_add_or_search_series(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing_season",
            "already_existed": True,
            "series_id": 5678,
            "title": "Severance",
            "year": 2022,
            "season": 2,
            "has_file": True,
            "is_complete": False,
            "monitored": True,
            "search_initiated": True,
            "message": "Initiated search for season 2 of 'Severance'.",
        }

    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "fake-key")
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search_series)
    stub_arr_lookup(monkeypatch, sonarr, in_library=True)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    res = await download_media(ctx, title="Severance", media_type="show", season=2)

    assert res["ok"] is True
    assert res["has_file"] is True
    assert res["is_complete"] is False
    assert res["monitored"] is True

    audit = db.exec(
        select(RequestAudit).where(
            RequestAudit.user_id == viewer.id,
            RequestAudit.title == "Severance",
        )
    ).first()
    assert audit is not None
    assert audit.result == "submitted"


@pytest.mark.asyncio
async def test_execute_download_media_monitor_put_failure_propagates_monitored_false_and_warning(
    viewer: User, db: Session, monkeypatch
):
    """When Radarr/Sonarr monitor PUT fails, execute_download_media returns monitored=False, warning, warning_code, diagnostic, and localized warning copy."""
    async def fake_add_or_search_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 55,
            "title": "Inception",
            "year": 2010,
            "has_file": False,
            "is_complete": False,
            "monitored": False,
            "search_initiated": True,
            "warning": "Failed to update monitored state: HTTP 500",
            "warning_code": "monitored_state_update_failed",
            "diagnostic": "HTTP 500",
            "message": "Initiated search for 'Inception'. Warning: Failed to update monitored state: HTTP 500",
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_or_search_movie)
    stub_arr_lookup(monkeypatch, radarr, in_library=True)

    # English locale
    viewer.locale = "en"
    ctx_en = ToolContext(user=viewer, session=db)
    res_en = await download_media(ctx_en, title="Inception", media_type="movie")

    assert res_en["ok"] is True
    assert res_en["monitored"] is False
    assert res_en["warning"] == "Failed to update monitored state: HTTP 500"
    assert res_en["warning_code"] == "monitored_state_update_failed"
    assert res_en["diagnostic"] == "HTTP 500"
    assert "Warning: Could not update the monitored state." in res_en["message"]
    assert "HTTP 500" not in res_en["message"]

    # Greek locale
    viewer.locale = "el"
    ctx_el = ToolContext(user=viewer, session=db)
    res_el = await download_media(ctx_el, title="Inception", media_type="movie")

    assert res_el["monitored"] is False
    assert res_el["warning"] == "Failed to update monitored state: HTTP 500"
    assert res_el["warning_code"] == "monitored_state_update_failed"
    assert "Προειδοποίηση: Δεν ήταν δυνατή η ενημέρωση της κατάστασης παρακολούθησης." in res_el["message"]
    assert "Failed to update monitored state" not in res_el["message"]
    assert "HTTP 500" not in res_el["message"]


@pytest.mark.asyncio
async def test_base_arr_client_emits_warning_code_on_monitor_put_failure(monkeypatch):
    """BaseArrClient sets warning_code='monitored_state_update_failed' alongside warning/diagnostic."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    radarr.get_by_external_id.cache_clear()
    radarr.lookup.cache_clear()

    with respx.mock(base_url="http://radarr.test:7878") as mock:
        mock.get("/api/v3/movie", params={"tmdbId": "27205"}).respond(
            200,
            json=[
                {
                    "id": 55,
                    "title": "Inception",
                    "year": 2010,
                    "tmdbId": 27205,
                    "monitored": False,
                    "hasFile": False,
                    "tags": [],
                }
            ],
        )
        mock.get("/api/v3/tag").respond(200, json=[])
        mock.put("/api/v3/movie/55").respond(400, json={"message": "Bad monitor payload"})
        mock.post("/api/v3/command").respond(201, json={"id": 999, "name": "MoviesSearch"})

        res = await radarr.add_or_search_movie(term="Inception", tmdb_id=27205, search_now=True)

    assert res["ok"] is True
    assert res["monitored"] is False
    assert res["warning_code"] == "monitored_state_update_failed"
    assert res["warning"].startswith("Failed to update monitored state:")
    assert res["diagnostic"]
    assert "Warning: Failed to update monitored state:" in res["message"]


@pytest.mark.asyncio
async def test_execute_download_media_clears_availability_and_queue_caches(
    viewer: User, db: Session, monkeypatch
):
    """Successful chat kickstarts clear build_availability_index and *arr queue caches."""
    from app.routers.requests import build_availability_index

    cleared: list[str] = []

    def track_clear(name: str):
        def _clear():
            cleared.append(name)
        return _clear

    async def fake_add_or_search_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 123,
            "title": "Arrival",
            "year": 2016,
            "has_file": False,
            "monitored": True,
            "search_initiated": True,
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-key")
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_or_search_movie)
    monkeypatch.setattr(build_availability_index, "cache_clear", track_clear("availability"))
    monkeypatch.setattr(radarr.get_queue.__func__, "cache_clear", track_clear("radarr_queue"))
    monkeypatch.setattr(sonarr.get_queue.__func__, "cache_clear", track_clear("sonarr_queue"))
    stub_arr_lookup(monkeypatch, radarr, in_library=True)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    res = await download_media(ctx, title="Arrival", media_type="movie")
    assert res["ok"] is True
    assert set(cleared) == {"availability", "radarr_queue", "sonarr_queue"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("resolved_type", "expected_service"),
    [("movie", "radarr"), ("show", "sonarr")],
)
async def test_dispatch_arr_auto_search_unified_pre_dispatch_guardrails(
    viewer: User,
    db: Session,
    monkeypatch,
    resolved_type: str,
    expected_service: str,
):
    """dispatch_arr_auto_search enforces configured, ownership, and watchlist sync uniformly."""
    import app.media_requests as media_requests
    from app.integrations.plex_discover import plex_discover

    client = radarr if resolved_type == "movie" else sonarr
    ownership_calls: list[dict] = []
    watchlist_calls: list[tuple[str, str]] = []
    dispatch_calls: list[dict] = []

    async def fake_ownership(user, session, **kwargs):
        ownership_calls.append(kwargs)
        return False

    async def fake_add_watchlist(rating_key: str, token: str):
        watchlist_calls.append((rating_key, token))

    async def fake_dispatch(term, **kwargs):
        dispatch_calls.append({"term": term, **kwargs})
        id_key = "movie_id" if resolved_type == "movie" else "series_id"
        return {
            "ok": True,
            "action": "searched_existing",
            id_key: 777 if resolved_type == "movie" else 888,
            "title": term,
            "year": kwargs.get("year"),
            "has_file": False,
            "is_complete": False,
        }

    monkeypatch.setattr(media_requests, "check_auto_search_ownership", fake_ownership)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_watchlist)
    if resolved_type == "movie":
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_dispatch)
    else:
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_dispatch)

    # 1. Unconfigured client short-circuits before ownership, watchlist sync, or dispatch.
    monkeypatch.setattr(client, "base_url", None)
    monkeypatch.setattr(client, "api_key", None)
    res_unconf = await media_requests.dispatch_arr_auto_search(
        viewer,
        db,
        title="Dune" if resolved_type == "movie" else "Severance",
        resolved_type=resolved_type,
        year=2022,
        tmdb_id=111,
        tvdb_id=222,
        season=2,
        plex_token="tok-1",
        rating_key="rk-1",
        enforce_ownership=True,
        sync_watchlist=True,
    )
    assert res_unconf == {"blocked_reason": "not_configured", "service": expected_service}
    assert ownership_calls == []
    assert watchlist_calls == []
    assert dispatch_calls == []

    # 2. Configured client enforces ownership with media-specific IDs/season before watchlist sync or dispatch.
    monkeypatch.setattr(client, "base_url", f"http://{expected_service}.test:8080")
    monkeypatch.setattr(client, "api_key", "fake-key")
    res_blocked = await media_requests.dispatch_arr_auto_search(
        viewer,
        db,
        title="Dune" if resolved_type == "movie" else "Severance",
        resolved_type=resolved_type,
        year=2022,
        tmdb_id=111,
        tvdb_id=222,
        season=2,
        plex_token="tok-1",
        rating_key="rk-1",
        request_id=42,
        enforce_ownership=True,
        sync_watchlist=True,
    )
    assert res_blocked == {"blocked_reason": "not_owner_request"}
    assert len(ownership_calls) == 1
    assert ownership_calls[0]["client"] is client
    assert ownership_calls[0]["resolved_type"] == resolved_type
    assert ownership_calls[0]["tmdb_id"] == (111 if resolved_type == "movie" else None)
    assert ownership_calls[0]["tvdb_id"] == (None if resolved_type == "movie" else 222)
    assert ownership_calls[0]["season"] == (None if resolved_type == "movie" else 2)
    assert ownership_calls[0]["request_id"] == 42
    assert watchlist_calls == []
    assert dispatch_calls == []

    # 3. Allowed ownership runs best-effort watchlist sync (swallowing errors) and dispatches to the right client.
    async def allow_ownership(user, session, **kwargs):
        ownership_calls.append(kwargs)
        return True

    async def failing_watchlist(rating_key: str, token: str):
        watchlist_calls.append((rating_key, token))
        raise RuntimeError("plex discover unreachable")

    monkeypatch.setattr(media_requests, "check_auto_search_ownership", allow_ownership)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", failing_watchlist)

    res_ok = await media_requests.dispatch_arr_auto_search(
        viewer,
        db,
        title="Dune" if resolved_type == "movie" else "Severance",
        resolved_type=resolved_type,
        year=2022,
        tmdb_id=111,
        tvdb_id=222,
        season=2,
        plex_token="tok-1",
        rating_key="rk-1",
        enforce_ownership=True,
        sync_watchlist=True,
    )
    assert res_ok["is_ok"] is True
    assert res_ok["service"] == expected_service
    assert watchlist_calls == [("rk-1", "tok-1")]
    assert len(dispatch_calls) == 1
    audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == viewer.id)).first()
    assert audit is not None
    assert audit.external_id == ("777" if resolved_type == "movie" else "888")


def test_endpoint_auto_search_monitor_put_failure_sanitizes_for_non_admin_and_preserves_for_admin(
    client: TestClient, viewer: User, owner: User, db: Session, monkeypatch
):
    """POST /api/requests/auto-search forwards warning_code to all users, omits raw warning/diagnostic and raw exception message for non-admins, and keeps diagnostics for admins."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Inception",
            media_type="movie",
            year=2010,
            backend="radarr",
            external_id="27205",
            result="submitted",
        )
    )
    db.commit()

    def _mock_radarr_monitor_put_failure(mock):
        mock.get("/api/v3/movie", params={"tmdbId": "27205"}).respond(
            200,
            json=[
                {
                    "id": 55,
                    "title": "Inception",
                    "year": 2010,
                    "tmdbId": 27205,
                    "monitored": False,
                    "hasFile": False,
                    "tags": [],
                }
            ],
        )
        mock.get("/api/v3/tag").respond(200, json=[])
        mock.put("/api/v3/movie/55").respond(400, json={"message": "Bad monitor payload /internal/radarr/db"})
        mock.post("/api/v3/command").respond(201, json={"id": 999, "name": "MoviesSearch"})

    # 1. Standard (non-admin) user: receives warning_code, no warning/diagnostic, and sanitized message
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    radarr.get_by_external_id.cache_clear()
    radarr.lookup.cache_clear()
    radarr.get_tags.cache_clear()
    with respx.mock(base_url="http://radarr.test:7878") as mock:
        _mock_radarr_monitor_put_failure(mock)
        viewer_resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Inception", "media_type": "movie", "year": 2010, "tmdb_id": 27205},
        )

    assert viewer_resp.status_code == 200
    viewer_data = viewer_resp.json()
    assert viewer_data["ok"] is True
    assert viewer_data["monitored"] is False
    assert viewer_data["warning_code"] == "monitored_state_update_failed"
    assert "warning" not in viewer_data
    assert "diagnostic" not in viewer_data
    assert "Bad monitor payload" not in viewer_data["message"]
    assert "/internal/radarr/db" not in viewer_data["message"]
    assert "400" not in viewer_data["message"]
    assert "Failed to update monitored state" not in viewer_data["message"]

    # 2. Admin user: receives warning_code plus raw warning and diagnostic for troubleshooting
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    radarr.get_by_external_id.cache_clear()
    radarr.lookup.cache_clear()
    radarr.get_tags.cache_clear()
    with respx.mock(base_url="http://radarr.test:7878") as mock:
        _mock_radarr_monitor_put_failure(mock)
        admin_resp = client.post(
            "/api/requests/auto-search",
            json={"title": "Inception", "media_type": "movie", "year": 2010, "tmdb_id": 27205},
        )

    assert admin_resp.status_code == 200
    admin_data = admin_resp.json()
    assert admin_data["ok"] is True
    assert admin_data["monitored"] is False
    assert admin_data["warning_code"] == "monitored_state_update_failed"
    assert admin_data["warning"].startswith("Failed to update monitored state:")
    assert admin_data["diagnostic"]
    assert "400" in admin_data["diagnostic"]


def test_endpoint_auto_search_sonarr_episode_monitor_put_failure_sanitizes_for_non_admin(
    client: TestClient, viewer: User, owner: User, monkeypatch
):
    """Sonarr episode monitor PUT failure via POST /api/requests/auto-search follows the same admin-only diagnostic boundary."""
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")

    def _mock_sonarr_episode_put_failure(mock):
        mock.get("/api/v3/series", params={"tvdbId": "371980"}).respond(
            200,
            json=[
                {
                    "id": 88,
                    "title": "Severance",
                    "year": 2022,
                    "tvdbId": 371980,
                    "monitored": True,
                    "seasons": [{"seasonNumber": 2, "monitored": True}],
                    "tags": [],
                }
            ],
        )
        mock.get("/api/v3/tag").respond(200, json=[])
        mock.get("/api/v3/episode", params={"seriesId": "88", "seasonNumber": "2"}).respond(
            200,
            json=[
                {
                    "id": 8801,
                    "seriesId": 88,
                    "seasonNumber": 2,
                    "episodeNumber": 3,
                    "monitored": False,
                    "hasFile": False,
                }
            ],
        )
        mock.put("/api/v3/episode/8801").respond(422, json={"message": "Episode monitor locked"})
        mock.post("/api/v3/command").respond(201, json={"id": 1001, "name": "EpisodeSearch"})

    # Non-admin
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    sonarr.get_by_external_id.cache_clear()
    sonarr.lookup.cache_clear()
    sonarr.get_tags.cache_clear()
    with respx.mock(base_url="http://sonarr.test:8989") as mock:
        _mock_sonarr_episode_put_failure(mock)
        viewer_resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Severance",
                "media_type": "show",
                "year": 2022,
                "tvdb_id": 371980,
                "season": 2,
                "episode": 3,
            },
        )

    assert viewer_resp.status_code == 200
    viewer_data = viewer_resp.json()
    assert viewer_data["ok"] is True
    assert viewer_data["monitored"] is False
    assert viewer_data["warning_code"] == "monitored_state_update_failed"
    assert "warning" not in viewer_data
    assert "diagnostic" not in viewer_data
    assert "Episode monitor locked" not in viewer_data["message"]
    assert "422" not in viewer_data["message"]

    # Admin
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    sonarr.get_by_external_id.cache_clear()
    sonarr.lookup.cache_clear()
    sonarr.get_tags.cache_clear()
    with respx.mock(base_url="http://sonarr.test:8989") as mock:
        _mock_sonarr_episode_put_failure(mock)
        admin_resp = client.post(
            "/api/requests/auto-search",
            json={
                "title": "Severance",
                "media_type": "show",
                "year": 2022,
                "tvdb_id": 371980,
                "season": 2,
                "episode": 3,
            },
        )

    assert admin_resp.status_code == 200
    admin_data = admin_resp.json()
    assert admin_data["ok"] is True
    assert admin_data["monitored"] is False
    assert admin_data["warning_code"] == "monitored_state_update_failed"
    assert admin_data["warning"].startswith("Failed to update monitored state:")
    assert admin_data["diagnostic"]
    assert "422" in admin_data["diagnostic"]





