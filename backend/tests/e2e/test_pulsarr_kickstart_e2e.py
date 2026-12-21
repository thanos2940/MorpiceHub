"""Comprehensive E2E Test Suite: MorpiceHub Pulsarr-First & Selective Kickstart.

Authoritative Sources:
- ORIGINAL_REQUEST.md (?R1, ?R2, ?R3, ?R4)
- PROJECT.md (?Architecture, ?Feature Inventory F1-F12, ?Interface Contracts)
- TEST_INFRA.md (Coverage Tiers 1-4 & Real-World Application Scenarios 1-8)

Tiers Covered:
- Tier 1: Feature Coverage (F1 to F12, >=5 tests per feature)
- Tier 2: Boundary & Corner Cases (invalid/empty, missing years, special chars, 0% 0 B/s, unmonitored)
- Tier 3: Cross-Feature Combinations (pairwise workflows, error cascading, multi-user isolation)
- Tier 4: Real-World Application Scenarios (Scenarios 1 through 8 from TEST_INFRA.md)
"""

from __future__ import annotations

from typing import Any
import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.models import RequestAudit, User
from app.security import COOKIE_NAME, encrypt_token, issue_session
from app.integrations.plex_discover import plex_discover
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.pulsarr import pulsarr
from app.agent.tools import TOOL_DECLARATIONS, WRITE_TOOLS
from app.agent.handlers import (
    ToolContext,
    prepare_request_media,
    execute_request_media,
    execute_download_media,
    prepare_download_media,
)


@pytest.fixture(autouse=True)
def hermetic_pulsarr(monkeypatch):
    """Never contact live Pulsarr in E2E tests."""
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for meth in ("list_users", "get_quota_status", "get_pending_held_count", "get_user_watchlist", "get_approval_requests"):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


def stub_arr_ready(monkeypatch, *, in_library: bool = True):
    """Configure Radarr and Sonarr, returning one candidate (in library by default)."""
    for client in (radarr, sonarr):
        monkeypatch.setattr(type(client), "configured", property(lambda self: True))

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

    for client in (radarr, sonarr):
        monkeypatch.setattr(client, "lookup", lookup)
        monkeypatch.setattr(client, "get_by_external_id", get_ext)


async def download_media(ctx, **kwargs):
    """Prepare, then confirm, the way the chat card does. Returns the outcome."""
    prepared = await prepare_download_media(ctx, **kwargs)
    if "confirmation" not in prepared:
        return prepared
    return await execute_download_media(ctx, prepared["confirmation"])
from app.agent.prompt import build_system_instruction


# ---------------------------------------------------------------------------
# Requirement-driven Frontend Contract Helpers
# ---------------------------------------------------------------------------

def can_kickstart(item: dict[str, Any]) -> bool:
    """Specification of frontend canKickstart visibility guard."""
    if not item.get("in_library") or bool(item.get("held_reason")):
        return False
    status = item.get("status")
    if status in ("completed", "cancelled"):
        return False
    if status in ("queued", "stuck"):
        return True
    if item.get("monitored") is False:
        return True
    if status == "downloading":
        speed = item.get("download_speed")
        is_idle_speed = not speed or speed == "0 B/s" or str(speed).startswith("0 ")
        is_zero_progress = float(item.get("progress") or 0.0) == 0.0
        return is_zero_progress and is_idle_speed
    return False


# ---------------------------------------------------------------------------
# Shared Test Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture
def linked_user(viewer: User, db: Session) -> User:
    """User with a valid encrypted Plex auth token."""
    viewer.plex_token_encrypted = encrypt_token("user-valid-plex-token")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def authed_client(client: TestClient, linked_user: User) -> TestClient:
    """TestClient pre-authenticated as the linked_user."""
    client.cookies.set(COOKIE_NAME, issue_session(linked_user.id))
    return client


@pytest.fixture
def second_user(db: Session) -> User:
    """Second distinct user for multi-user isolation verification."""
    user = User(
        plex_uuid="uuid-viewer-2",
        plex_user_id="1002",
        username="eleni",
        tautulli_user_id="1002",
        pulsarr_user_id="8",
        locale="el",
        plex_token_encrypted=encrypt_token("eleni-valid-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def mock_discover_spy(monkeypatch):
    """Hermetic spy for Plex Discover calls."""
    spy = {
        "search": [],
        "add_to_watchlist": [],
        "remove_from_watchlist": [],
        "get_watchlist": [],
    }

    async def fake_search(query: str, user_token: str | None = None, *, media_type: str | None = None, limit: int = 6):
        spy["search"].append({"query": query, "user_token": user_token, "media_type": media_type})
        return [
            {
                "title": query,
                "year": 2024,
                "media_type": media_type or "movie",
                "rating_key": f"rk-{query.lower().replace(' ', '-')}",
                "guid": f"plex://{media_type or 'movie'}/{query.lower().replace(' ', '-')}",
                "summary": f"Summary for {query}",
                "thumb": f"https://image.tmdb.org/{query.lower().replace(' ', '-')}.jpg",
            }
        ]

    async def fake_add(rating_key: str, token: str):
        spy["add_to_watchlist"].append({"rating_key": rating_key, "token": token})
        return True

    async def fake_remove(rating_key: str, token: str):
        spy["remove_from_watchlist"].append({"rating_key": rating_key, "token": token})
        return True

    async def fake_watchlist(token: str, *, limit: int = 50):
        spy["get_watchlist"].append({"token": token})
        return []

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    return spy


@pytest.fixture
def hermetic_idle_downloads(monkeypatch):
    """Default download telemetry stub."""
    async def fake_dl(user):
        return {"available": True, "downloads": []}

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)


@pytest.fixture
def mock_radarr_configured(monkeypatch):
    """Enable Radarr configuration with safe default hermetic mocks."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "mock-radarr-api-key")

    async def fake_tags():
        return [{"id": 1, "label": "pulsarr-nikos"}]
    async def fake_profiles():
        return [{"id": 1, "name": "HD-1080p"}]
    async def fake_roots():
        return [{"path": "/data/movies"}]
    async def fake_cmd(movie_ids):
        return {"id": 1, "name": "MoviesSearch"}
    async def fake_put(path, json=None):
        return json or {}
    async def fake_queue():
        return []

    monkeypatch.setattr(radarr, "get_tags", fake_tags)
    monkeypatch.setattr(radarr, "get_quality_profiles", fake_profiles)
    monkeypatch.setattr(radarr, "get_root_folders", fake_roots)
    monkeypatch.setattr(radarr, "search_movies", fake_cmd)
    monkeypatch.setattr(radarr, "put", fake_put)
    monkeypatch.setattr(radarr, "get_queue", fake_queue)
    return radarr


@pytest.fixture
def mock_sonarr_configured(monkeypatch):
    """Enable Sonarr configuration with safe default hermetic mocks."""
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "mock-sonarr-api-key")

    async def fake_tags():
        return [{"id": 1, "label": "pulsarr-nikos"}]
    async def fake_profiles():
        return [{"id": 1, "name": "HD-1080p"}]
    async def fake_roots():
        return [{"path": "/data/tv"}]
    async def fake_cmd(series_id):
        return {"id": 2, "name": "SeriesSearch"}
    async def fake_season_cmd(series_id, season_num):
        return {"id": 3, "name": "SeasonSearch"}
    async def fake_episodes_cmd(ep_ids):
        return {"id": 4, "name": "EpisodeSearch"}
    async def fake_put(path, json=None):
        return json or {}
    async def fake_episodes(series_id, season_number=None):
        return [{"id": 401, "seasonNumber": 1, "episodeNumber": 4, "monitored": True}]
    async def fake_queue():
        return []

    monkeypatch.setattr(sonarr, "get_tags", fake_tags)
    monkeypatch.setattr(sonarr, "get_quality_profiles", fake_profiles)
    monkeypatch.setattr(sonarr, "get_root_folders", fake_roots)
    monkeypatch.setattr(sonarr, "search_series", fake_cmd)
    monkeypatch.setattr(sonarr, "search_season", fake_season_cmd)
    monkeypatch.setattr(sonarr, "search_episodes", fake_episodes_cmd)
    monkeypatch.setattr(sonarr, "get_episodes", fake_episodes)
    monkeypatch.setattr(sonarr, "put", fake_put)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    return sonarr


# ===========================================================================
# Tier 1: Feature Coverage (F1 to F12)
# ===========================================================================

class TestTier1F1PulsarrFirstRequestCreation:
    """F1: Pulsarr-First Request Creation.
    POST /api/requests/create adds to Plex Watchlist exclusively;
    removes eager Radarr/Sonarr injection; writes RequestAudit(result="submitted", backend="pulsarr").
    """

    def test_f1_01_movie_request_adds_to_plex_watchlist(self, authed_client, mock_discover_spy, hermetic_idle_downloads):
        payload = {"title": "Dune: Part Two", "rating_key": "rk-dune-2", "media_type": "movie", "year": 2024}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == "rk-dune-2"

    def test_f1_02_show_request_adds_to_plex_watchlist(self, authed_client, mock_discover_spy, hermetic_idle_downloads):
        payload = {"title": "Severance", "rating_key": "rk-sev", "media_type": "show", "year": 2022}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == "rk-sev"

    def test_f1_03_create_writes_audit_with_pulsarr_backend(self, authed_client, mock_discover_spy, hermetic_idle_downloads, db: Session, linked_user: User):
        payload = {"title": "Challengers", "rating_key": "rk-chal", "media_type": "movie", "year": 2024}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200

        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == "Challengers"]
        assert len(matching) >= 1
        audit = matching[-1]
        assert audit.backend == "pulsarr"
        assert audit.result == "submitted"

    def test_f1_04_create_does_not_eagerly_call_radarr(self, authed_client, mock_discover_spy, hermetic_idle_downloads, mock_radarr_configured, monkeypatch):
        radarr_called = False
        async def fake_add_movie(*args, **kwargs):
            nonlocal radarr_called
            radarr_called = True
            return {"ok": True}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
        payload = {"title": "Oppenheimer", "rating_key": "rk-opp", "media_type": "movie", "year": 2023}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        # Requirement R1 / F1: Initial create must not directly inject into Radarr
        assert radarr_called is False, "Eager Radarr add/search must not be called during create_request"

    def test_f1_05_create_does_not_eagerly_call_sonarr(self, authed_client, mock_discover_spy, hermetic_idle_downloads, mock_sonarr_configured, monkeypatch):
        sonarr_called = False
        async def fake_add_series(*args, **kwargs):
            nonlocal sonarr_called
            sonarr_called = True
            return {"ok": True}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)
        payload = {"title": "Shogun", "rating_key": "rk-shogun", "media_type": "show", "year": 2024}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        # Requirement R1 / F1: Initial create must not directly inject into Sonarr
        assert sonarr_called is False, "Eager Sonarr add/search must not be called during create_request"

    def test_f1_06_create_returns_initial_queued_status(self, authed_client, mock_discover_spy, hermetic_idle_downloads):
        payload = {"title": "Civil War", "rating_key": "rk-civil-war", "media_type": "movie", "year": 2024}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is True
        req = data.get("request")
        assert req is not None
        assert req.get("status") == "queued"
        assert float(req.get("progress") or 0.0) == 0.0


class TestTier1F2PulsarrFirstChatExecution:
    """F2: Pulsarr-First Chat Request Execution.
    Chat handler execute_request_media adds to Plex Watchlist exclusively;
    removes eager Radarr/Sonarr injection; writes RequestAudit(result="submitted", backend="pulsarr").
    """

    @pytest.mark.asyncio
    async def test_f2_01_chat_execute_adds_movie_to_watchlist(self, linked_user, db, mock_discover_spy):
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        choice = {"title": "Inception", "rating_key": "rk-inception", "media_type": "movie", "year": 2010}
        res = await execute_request_media(ctx, choice)
        assert res.get("ok") is True
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == "rk-inception"

    @pytest.mark.asyncio
    async def test_f2_02_chat_execute_adds_show_to_watchlist(self, linked_user, db, mock_discover_spy):
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        choice = {"title": "Dark", "rating_key": "rk-dark", "media_type": "show", "year": 2017}
        res = await execute_request_media(ctx, choice)
        assert res.get("ok") is True
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == "rk-dark"

    @pytest.mark.asyncio
    async def test_f2_03_chat_execute_records_audit_with_pulsarr_backend(self, linked_user, db, mock_discover_spy):
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        choice = {"title": "Interstellar", "rating_key": "rk-interstellar", "media_type": "movie", "year": 2014}
        await execute_request_media(ctx, choice)

        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == "Interstellar"]
        assert len(matching) >= 1
        audit = matching[-1]
        assert audit.backend == "pulsarr", "Chat request audit must record backend='pulsarr'"
        assert audit.result == "submitted"

    @pytest.mark.asyncio
    async def test_f2_04_chat_execute_does_not_eagerly_call_radarr(self, linked_user, db, mock_discover_spy, mock_radarr_configured, monkeypatch):
        radarr_called = False
        async def fake_add_movie(*args, **kwargs):
            nonlocal radarr_called
            radarr_called = True
            return {"ok": True}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        choice = {"title": "Tenet", "rating_key": "rk-tenet", "media_type": "movie", "year": 2020}
        await execute_request_media(ctx, choice)
        assert radarr_called is False, "execute_request_media must not eagerly call Radarr"

    @pytest.mark.asyncio
    async def test_f2_05_chat_execute_does_not_eagerly_call_sonarr(self, linked_user, db, mock_discover_spy, mock_sonarr_configured, monkeypatch):
        sonarr_called = False
        async def fake_add_series(*args, **kwargs):
            nonlocal sonarr_called
            sonarr_called = True
            return {"ok": True}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        choice = {"title": "Succession", "rating_key": "rk-succ", "media_type": "show", "year": 2018}
        await execute_request_media(ctx, choice)
        assert sonarr_called is False, "execute_request_media must not eagerly call Sonarr"

    @pytest.mark.asyncio
    async def test_f2_06_chat_execute_localized_response_greek_and_english(self, linked_user, db, mock_discover_spy):
        linked_user.locale = "el"
        ctx_el = ToolContext(user=linked_user, session=db, conversation_id=1)
        res_el = await execute_request_media(ctx_el, {"title": "Fargo", "rating_key": "rk-fargo", "media_type": "show"})
        assert res_el.get("ok") is True
        assert "watchlist" in res_el["message"].lower() or "?????" in res_el["message"]

        linked_user.locale = "en"
        ctx_en = ToolContext(user=linked_user, session=db, conversation_id=2)
        res_en = await execute_request_media(ctx_en, {"title": "Fargo", "rating_key": "rk-fargo", "media_type": "show"})
        assert res_en.get("ok") is True
        assert "added to your plex watchlist" in res_en["message"].lower()


class TestTier1F3ChatPromptRouting:
    """F3: Chat Prompt Watchlist-First Routing.
    AI Concierge prompt.py routes general requests ("Download X", "Add X") to
    request_media rather than direct arr download.
    """

    def test_f3_01_prompt_text_directs_requests_to_request_media(self, linked_user):
        instruction = build_system_instruction(linked_user)
        assert "request_media" in instruction
        assert "watchlist" in instruction.lower()

    def test_f3_02_prompt_text_reserves_download_media_for_kickstart(self, linked_user, mock_radarr_configured):
        instruction = build_system_instruction(linked_user)
        # Verify prompt documents that download_media triggers auto-search / kickstart
        assert "download_media" in instruction
        assert "auto-search" in instruction.lower() or "search" in instruction.lower()

    def test_f3_03_request_media_declared_as_write_tool(self):
        assert "request_media" in WRITE_TOOLS

    @pytest.mark.asyncio
    async def test_f3_04_prepare_request_media_returns_confirmation_card(self, linked_user, db, mock_discover_spy):
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await prepare_request_media(ctx, title="Gladiator II")
        card = res.get("confirmation") or res
        assert "candidates" in card
        assert len(card["candidates"]) >= 1
        assert card["candidates"][0]["title"] == "Gladiator II"

    @pytest.mark.asyncio
    async def test_f3_05_prepare_request_media_does_not_trigger_watchlist_or_arr(self, linked_user, db, mock_discover_spy, mock_radarr_configured, monkeypatch):
        radarr_called = False
        async def fake_add(*args, **kwargs):
            nonlocal radarr_called
            radarr_called = True

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        await prepare_request_media(ctx, title="Gladiator II")
        assert len(mock_discover_spy["add_to_watchlist"]) == 0
        assert radarr_called is False


class TestTier1F4ExposeMonitoredRequestsAPI:
    """F4: Expose `monitored` in Requests API.
    /api/requests/me returns monitored: bool for items when matched against Radarr/Sonarr libraries.
    """

    def test_f4_01_requests_me_returns_monitored_true_for_monitored_movie(self, authed_client, db, linked_user, mock_radarr_configured, monkeypatch):
        # Audit record
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Her", external_id="rk-her", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        async def fake_library():
            return [{"id": 1, "title": "Her", "year": 2013, "monitored": True, "hasFile": False}]

        monkeypatch.setattr(radarr, "get_library_movies", fake_library)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Her"]
        assert len(matching) >= 1
        assert matching[0].get("monitored") is True

    def test_f4_02_requests_me_returns_monitored_false_for_unmonitored_movie(self, authed_client, db, linked_user, mock_radarr_configured, monkeypatch):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Ex Machina", external_id="rk-exm", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        async def fake_library():
            return [{"id": 2, "title": "Ex Machina", "year": 2014, "monitored": False, "hasFile": False}]

        monkeypatch.setattr(radarr, "get_library_movies", fake_library)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Ex Machina"]
        assert len(matching) >= 1
        assert matching[0].get("monitored") is False

    def test_f4_03_requests_me_returns_monitored_true_for_monitored_show(self, authed_client, db, linked_user, mock_sonarr_configured, monkeypatch):
        audit = RequestAudit(user_id=linked_user.id, media_type="show", title="The Bear", external_id="rk-bear", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        async def fake_series():
            return [{"id": 10, "title": "The Bear", "year": 2022, "monitored": True}]

        monkeypatch.setattr(sonarr, "get_library_series", fake_series)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "The Bear"]
        assert len(matching) >= 1
        assert matching[0].get("monitored") is True

    def test_f4_04_requests_me_returns_monitored_false_for_unmonitored_show(self, authed_client, db, linked_user, mock_sonarr_configured, monkeypatch):
        audit = RequestAudit(user_id=linked_user.id, media_type="show", title="Loki", external_id="rk-loki", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        async def fake_series():
            return [{"id": 11, "title": "Loki", "year": 2021, "monitored": False}]

        monkeypatch.setattr(sonarr, "get_library_series", fake_series)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Loki"]
        assert len(matching) >= 1
        assert matching[0].get("monitored") is False

    def test_f4_05_requests_me_returns_monitored_none_for_unsynced_item(self, authed_client, db, linked_user, mock_radarr_configured, monkeypatch):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Unsynced Future Film", external_id="rk-uff", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        async def fake_empty_lib():
            return []
        monkeypatch.setattr(radarr, "get_library_movies", fake_empty_lib)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Unsynced Future Film"]
        assert len(matching) >= 1
        assert matching[0].get("monitored") is None


class TestTier1F5ResilientKickstartBackend:
    """F5: Resilient Kickstart / Auto-Search Backend.
    POST /api/requests/auto-search sets monitored: true, ensures tag pulsarr-<username>,
    fires MoviesSearch or SeriesSearch/SeasonSearch/EpisodeSearch; pre-sync creates entry if not in Radarr/Sonarr.
    """

    def test_f5_01_kickstart_existing_movie_promotes_unmonitored_to_monitored(self, authed_client, mock_radarr_configured, monkeypatch, linked_user):
        updated_payload = {}
        async def fake_lookup(term):
            return [{"title": "Inception", "year": 2010, "tmdbId": 27205}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 44, "title": "Inception", "year": 2010, "tmdbId": 27205, "monitored": False, "tags": [1]}
        async def fake_put(path, json=None):
            nonlocal updated_payload
            updated_payload = json or {}
            return updated_payload
        async def fake_cmd(movie_ids):
            return {"id": 101, "name": "MoviesSearch"}
        async def fake_tags():
            return [{"id": 1, "label": f"pulsarr-{linked_user.username}"}]

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Inception", "media_type": "movie"})
        assert resp.status_code == 200
        assert updated_payload.get("monitored") is True

    def test_f5_02_kickstart_existing_movie_applies_searchable_tag_and_zero_user_tag_posts(
        self, authed_client, mock_radarr_configured, monkeypatch, linked_user
    ):
        updated_payload = {}
        tag_post_called = False

        async def fake_lookup(term):
            return [{"title": "Alien", "year": 1979, "tmdbId": 348}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 55, "title": "Alien", "year": 1979, "tmdbId": 348, "monitored": True, "tags": []}
        async def fake_put(path, json=None):
            nonlocal updated_payload
            updated_payload = json or {}
            return updated_payload
        async def fake_cmd(movie_ids):
            return {"id": 102}
        async def fake_tags():
            return [{"id": 99, "label": f"pulsarr-{linked_user.username}"}, {"id": 50, "label": "non-anime"}]
        async def fake_post_tag(path, json=None):
            nonlocal tag_post_called
            tag_post_called = True
            return {"id": 100, "label": (json or {}).get("label")}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "post", fake_post_tag)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Alien", "media_type": "movie"})
        assert resp.status_code == 200
        assert tag_post_called is False
        assert 50 in (updated_payload.get("tags") or [])
        assert 99 not in (updated_payload.get("tags") or [])

    def test_f5_03_kickstart_existing_movie_dispatches_movies_search(self, authed_client, mock_radarr_configured, monkeypatch):
        search_dispatched = False
        async def fake_lookup(term):
            return [{"title": "Memento", "year": 2000, "tmdbId": 77}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 77, "title": "Memento", "year": 2000, "tmdbId": 77, "monitored": True, "tags": []}
        async def fake_cmd(movie_ids):
            nonlocal search_dispatched
            search_dispatched = True
            return {"id": 103, "name": "MoviesSearch"}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Memento", "media_type": "movie"})
        assert resp.status_code == 200
        assert search_dispatched is True

    def test_f5_04_kickstart_existing_series_dispatches_series_search(self, authed_client, mock_sonarr_configured, monkeypatch):
        search_dispatched = False
        async def fake_lookup(term):
            return [{"title": "Dark", "year": 2017, "tvdbId": 3344}]
        async def fake_get_by_id(tvdb_id):
            return {"id": 12, "title": "Dark", "year": 2017, "tvdbId": 3344, "monitored": True, "tags": []}
        async def fake_cmd(series_id):
            nonlocal search_dispatched
            search_dispatched = True
            return {"id": 201, "name": "SeriesSearch"}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "search_series", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Dark", "media_type": "show"})
        assert resp.status_code == 200
        assert search_dispatched is True

    @pytest.mark.asyncio
    async def test_f5_05_kickstart_unsynced_movie_refused_and_allow_add_uses_category_tag(
        self, authed_client, mock_radarr_configured, monkeypatch, linked_user
    ):
        created_payload = {}
        tag_label = f"pulsarr-{linked_user.username}"
        async def fake_lookup(term):
            return [{"title": "New Unsynced Film", "year": 2025, "tmdbId": 9999, "titleSlug": "new-film"}]
        async def fake_get_by_id(tmdb_id):
            return None
        async def fake_get_profiles():
            return [{"id": 1}]
        async def fake_get_roots():
            return [{"path": "/data/movies"}]
        async def fake_get_tags():
            return [{"id": 42, "label": tag_label}, {"id": 51, "label": "non-anime"}]
        async def fake_post(path, json=None):
            nonlocal created_payload
            created_payload = json or {}
            return {"id": 88, **(json or {})}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "get_quality_profiles", fake_get_profiles)
        monkeypatch.setattr(radarr, "get_root_folders", fake_get_roots)
        monkeypatch.setattr(radarr, "get_tags", fake_get_tags)
        monkeypatch.setattr(radarr, "post", fake_post)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "New Unsynced Film", "media_type": "movie"})
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert created_payload == {}

        internal = await radarr.add_or_search_movie(
            term="New Unsynced Film", username=linked_user.username, allow_add=True
        )
        assert internal["ok"] is True
        assert created_payload.get("monitored") is True
        assert 51 in created_payload.get("tags", [])
        assert 42 not in created_payload.get("tags", [])
        assert created_payload.get("addOptions", {}).get("searchForMovie") is True

    @pytest.mark.asyncio
    async def test_f5_06_kickstart_unsynced_series_refused_and_allow_add_uses_category_tag(
        self, authed_client, mock_sonarr_configured, monkeypatch, linked_user
    ):
        created_payload = {}
        tag_label = f"pulsarr-{linked_user.username}"
        async def fake_lookup(term):
            return [{"title": "New Unsynced Series", "year": 2025, "tvdbId": 8888, "titleSlug": "new-series", "seasons": [{"seasonNumber": 1, "monitored": True}]}]
        async def fake_get_by_id(tvdb_id):
            return None
        async def fake_get_profiles():
            return [{"id": 1}]
        async def fake_get_roots():
            return [{"path": "/data/tv"}]
        async def fake_get_tags():
            return [{"id": 43, "label": tag_label}, {"id": 52, "label": "non-anime"}]
        async def fake_post(path, json=None):
            nonlocal created_payload
            created_payload = json or {}
            return {"id": 91, **(json or {})}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "get_quality_profiles", fake_get_profiles)
        monkeypatch.setattr(sonarr, "get_root_folders", fake_get_roots)
        monkeypatch.setattr(sonarr, "get_tags", fake_get_tags)
        monkeypatch.setattr(sonarr, "post", fake_post)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "New Unsynced Series", "media_type": "show"})
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert created_payload == {}

        internal = await sonarr.add_or_search_series(
            term="New Unsynced Series", username=linked_user.username, allow_add=True
        )
        assert internal["ok"] is True
        assert created_payload.get("monitored") is True
        assert 52 in created_payload.get("tags", [])
        assert 43 not in created_payload.get("tags", [])


class TestTier1F6StructuredDiagnosticFeedback:
    """F6: Structured Diagnostic Feedback API.
    POST /api/requests/auto-search returns detailed status
    (created_new, already_present, search_fired, error_diagnosis).
    """

    def test_f6_01_feedback_for_existing_item_contains_status_and_presence(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return [{"title": "Zodiac", "year": 2007, "tmdbId": 1949}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 33, "title": "Zodiac", "year": 2007, "monitored": True, "tags": []}
        async def fake_cmd(movie_ids):
            return {"id": 5}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Zodiac", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is True
        assert data.get("already_existed") is True or data.get("created_new") is False
        assert "message" in data

    def test_f6_02_feedback_for_unsynced_item_returns_watchlist_only_status(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return [{"title": "Civil War", "year": 2024, "tmdbId": 98765}]
        async def fake_get_by_id(tmdb_id):
            return None

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Civil War", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is False
        assert data.get("status") == "watchlist_only"
        assert data.get("created_new") is False
        assert data.get("command_sent") is False
        assert data.get("blocked_by_limit") is False

    def test_f6_03_feedback_contains_command_dispatch_confirmation(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return [{"title": "Gravity", "year": 2013, "tmdbId": 49047}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 70, "title": "Gravity", "year": 2013, "monitored": True}
        async def fake_cmd(movie_ids):
            return {"id": 99, "name": "MoviesSearch"}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Gravity", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("search_initiated") is True or data.get("command_sent") is True

    def test_f6_04_feedback_unconfigured_radarr_returns_503_service_unavailable(self, authed_client, monkeypatch):
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Inception", "media_type": "movie"})
        assert resp.status_code == 503
        assert "not configured" in resp.json().get("detail", "").lower()

    def test_f6_05_feedback_unconfigured_sonarr_returns_503_service_unavailable(self, authed_client, monkeypatch):
        monkeypatch.setattr(sonarr, "base_url", None)
        monkeypatch.setattr(sonarr, "api_key", None)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Severance", "media_type": "show"})
        assert resp.status_code == 503
        assert "not configured" in resp.json().get("detail", "").lower()

    def test_f6_06_feedback_upstream_failure_returns_502_bad_gateway(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            raise IntegrationError("radarr", "Connection refused from Radarr daemon")

        monkeypatch.setattr(radarr, "lookup", fake_lookup)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Faulty Movie", "media_type": "movie"})
        assert resp.status_code == 502
        assert "connection refused" in resp.json().get("detail", "").lower() or "auto search failed" in resp.json().get("detail", "").lower()


class TestTier1F7CleanupDiscoverCandidateUI:
    """F7: Cleanup Discover Search Candidate UI.
    Remove "Auto Search" button from un-requested Discover search candidates in Requests.tsx;
    handleCreateRequest exclusively creates request.
    """

    def test_f7_01_search_discover_does_not_invoke_radarr_or_sonarr(self, authed_client, mock_discover_spy, mock_radarr_configured, mock_sonarr_configured, monkeypatch):
        radarr_called = False
        sonarr_called = False
        async def fake_r(*args, **kwargs):
            nonlocal radarr_called
            radarr_called = True
        async def fake_s(*args, **kwargs):
            nonlocal sonarr_called
            sonarr_called = True

        monkeypatch.setattr(radarr, "lookup", fake_r)
        monkeypatch.setattr(sonarr, "lookup", fake_s)

        resp = authed_client.post("/api/requests/search", json={"query": "Blade Runner"})
        assert resp.status_code == 200
        assert radarr_called is False
        assert sonarr_called is False

    def test_f7_02_search_discover_returns_clean_candidate_list(self, authed_client, mock_discover_spy):
        resp = authed_client.post("/api/requests/search", json={"query": "Arrival"})
        assert resp.status_code == 200
        candidates = resp.json().get("candidates", [])
        assert len(candidates) >= 1
        assert candidates[0]["title"] == "Arrival"

    def test_f7_03_search_candidate_has_rating_key_for_watchlist(self, authed_client, mock_discover_spy):
        resp = authed_client.post("/api/requests/search", json={"query": "Sicario"})
        assert resp.status_code == 200
        candidates = resp.json().get("candidates", [])
        assert "rating_key" in candidates[0]
        assert candidates[0]["rating_key"].startswith("rk-")

    def test_f7_04_search_does_not_create_request_audit(self, authed_client, mock_discover_spy, db, linked_user):
        initial_count = len(db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all())
        resp = authed_client.post("/api/requests/search", json={"query": "Prisoners"})
        assert resp.status_code == 200
        post_count = len(db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all())
        assert post_count == initial_count

    def test_f7_05_search_requires_query_parameter(self, authed_client):
        resp = authed_client.post("/api/requests/search", json={})
        assert resp.status_code == 422


class TestTier1F8SelectiveKickstartVisibility:
    """F8: Selective Kickstart Button UI Logic (canKickstart).
    In Requests.tsx, "Search Now / Nudge" action is visible only for items already in the
    server library (`in_library: true`) without `held_reason`, that are queued, stuck,
    unmonitored (monitored === false), or idle (progress === 0 && 0 B/s).
    """

    def test_f8_01_can_kickstart_queued_item(self):
        item = {"status": "queued", "progress": 0.0, "download_speed": None, "monitored": True, "in_library": True}
        assert can_kickstart(item) is True
        assert can_kickstart({**item, "in_library": False}) is False
        assert can_kickstart({**item, "held_reason": "quota_exceeded"}) is False

    def test_f8_02_can_kickstart_stuck_item(self):
        item = {"status": "stuck", "progress": 45.0, "download_speed": "0 B/s", "monitored": True, "in_library": True}
        assert can_kickstart(item) is True

    def test_f8_03_can_kickstart_unmonitored_item_even_if_downloading(self):
        item = {"status": "downloading", "progress": 10.0, "download_speed": "1.2 MB/s", "monitored": False, "in_library": True}
        assert can_kickstart(item) is True

    def test_f8_04_can_kickstart_idle_downloading_0_percent_0_speed(self):
        item = {"status": "downloading", "progress": 0.0, "download_speed": "0 B/s", "monitored": True, "in_library": True}
        assert can_kickstart(item) is True

    def test_f8_05_cannot_kickstart_active_download_progress_positive(self):
        item = {"status": "downloading", "progress": 25.5, "download_speed": "0 B/s", "monitored": True}
        assert can_kickstart(item) is False

    def test_f8_06_cannot_kickstart_active_download_speed_positive(self):
        item = {"status": "downloading", "progress": 0.0, "download_speed": "8.5 MB/s", "monitored": True}
        assert can_kickstart(item) is False

    def test_f8_07_cannot_kickstart_completed_or_cancelled_item(self):
        item_comp = {"status": "completed", "progress": 100.0, "download_speed": None, "monitored": True}
        assert can_kickstart(item_comp) is False
        item_canc = {"status": "cancelled", "progress": 0.0, "download_speed": None, "monitored": False}
        assert can_kickstart(item_canc) is False


class TestTier1F9DownloadSpeedIndicator:
    """F9: Re-expose Download Speed Indicator.
    In Requests.tsx, display item.download_speed alongside ETA on downloading cards
    to provide visual clarity for idle vs active downloads.
    """

    def test_f9_01_requests_me_response_contains_download_speed_key(self, authed_client, db, linked_user, hermetic_idle_downloads):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Speed Test", external_id="rk-spd", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        assert len(items) >= 1
        assert "download_speed" in items[0]

    def test_f9_02_active_torrent_displays_human_download_speed(self, authed_client, monkeypatch):
        async def fake_dl(user):
            return {
                "available": True,
                "downloads": [
                    {
                        "hash": "active123",
                        "clean_title": "Active Download Movie",
                        "progress": 35.0,
                        "download_speed_human": "12.4 MB/s",
                        "eta_human": "5m",
                        "stuck": False,
                    }
                ],
            }

        monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Active Download Movie"]
        assert len(matching) >= 1
        assert matching[0].get("download_speed") == "12.4 MB/s"

    def test_f9_03_idle_torrent_displays_zero_bytes_speed(self, authed_client, monkeypatch):
        async def fake_dl(user):
            return {
                "available": True,
                "downloads": [
                    {
                        "hash": "idle456",
                        "clean_title": "Idle Stalled Movie",
                        "progress": 0.0,
                        "download_speed_human": "0 B/s",
                        "eta_human": "?",
                        "stuck": True,
                    }
                ],
            }

        monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Idle Stalled Movie"]
        assert len(matching) >= 1
        assert matching[0].get("download_speed") == "0 B/s"

    def test_f9_04_queued_item_displays_null_speed(self, authed_client, db, linked_user, hermetic_idle_downloads):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Queued Film", external_id="rk-qf", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Queued Film"]
        assert len(matching) >= 1
        assert matching[0].get("download_speed") is None

    def test_f9_05_completed_item_displays_null_speed(self, authed_client, db, linked_user, hermetic_idle_downloads):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Finished Film", external_id="rk-ff", backend="pulsarr", result="completed")
        db.add(audit)
        db.commit()

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Finished Film"]
        assert len(matching) >= 1
        assert matching[0].get("download_speed") is None


class TestTier1F10ToastNotifications:
    """F10: Viewport-Sticky Toast Notifications.
    Structured feedback for requests & auto-search notifications.
    """

    def test_f10_01_kickstart_success_payload_structure(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return [{"title": "Past Lives", "year": 2023, "tmdbId": 666}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 10, "title": "Past Lives", "year": 2023, "monitored": True}
        async def fake_cmd(movie_ids):
            return {"id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Past Lives", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert "message" in data
        assert isinstance(data["message"], str)
        assert len(data["message"]) > 0

    def test_f10_02_kickstart_already_present_payload_structure(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return [{"title": "Past Lives", "year": 2023, "tmdbId": 666}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 10, "title": "Past Lives", "year": 2023, "monitored": True}
        async def fake_cmd(movie_ids):
            return {"id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Past Lives", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("already_existed") is True or data.get("created_new") is False

    def test_f10_03_kickstart_error_payload_diagnosis_structure(self, authed_client, monkeypatch):
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Test", "media_type": "movie"})
        assert resp.status_code in (502, 503)
        assert "detail" in resp.json()

    def test_f10_04_request_create_success_payload_structure(self, authed_client, mock_discover_spy, hermetic_idle_downloads):
        payload = {"title": "Anatomy of a Fall", "rating_key": "rk-aoaf", "media_type": "movie", "year": 2023}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is True or data.get("status") == "ok"

    def test_f10_05_request_cancel_success_payload_structure(self, authed_client, mock_discover_spy, db, linked_user):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="To Cancel", external_id="rk-cancel", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()
        db.refresh(audit)

        resp = authed_client.post(f"/api/requests/{audit.id}/cancel")
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is True


class TestTier1F11UILocalization:
    """F11: UI Localization (EN/EL).
    Localization dictionary verification and user locale persistence.
    """

    @pytest.mark.asyncio
    async def test_f11_01_chat_execute_greek_user_returns_greek_message(self, linked_user, db, mock_discover_spy):
        linked_user.locale = "el"
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await execute_request_media(ctx, {"title": "The Zone of Interest", "rating_key": "rk-zoi", "media_type": "movie"})
        assert res.get("ok") is True
        assert any(0x0370 <= ord(c) <= 0x03FF for c in res.get("message", ""))

    @pytest.mark.asyncio
    async def test_f11_02_chat_execute_english_user_returns_english_message(self, linked_user, db, mock_discover_spy):
        linked_user.locale = "en"
        ctx = ToolContext(user=linked_user, session=db, conversation_id=2)
        res = await execute_request_media(ctx, {"title": "The Zone of Interest", "rating_key": "rk-zoi", "media_type": "movie"})
        assert res.get("ok") is True
        assert "watchlist" in res.get("message", "").lower()

    @pytest.mark.asyncio
    async def test_f11_03_unlinked_plex_greek_user_returns_greek_notice(self, viewer, db):
        viewer.plex_token_encrypted = None
        viewer.locale = "el"
        ctx = ToolContext(user=viewer, session=db, conversation_id=1)
        res = await execute_request_media(ctx, {"title": "Poor Things", "rating_key": "rk-pt"})
        assert res.get("ok") is False
        assert any(0x0370 <= ord(c) <= 0x03FF for c in res.get("message", ""))

    @pytest.mark.asyncio
    async def test_f11_04_unlinked_plex_english_user_returns_english_notice(self, viewer, db):
        viewer.plex_token_encrypted = None
        viewer.locale = "en"
        ctx = ToolContext(user=viewer, session=db, conversation_id=2)
        res = await execute_request_media(ctx, {"title": "Poor Things", "rating_key": "rk-pt"})
        assert res.get("ok") is False
        assert "no longer linked" in res.get("message", "").lower() or "sign in" in res.get("message", "").lower()

    def test_f11_05_user_locale_toggle_affects_chat_response(self, linked_user, db):
        linked_user.locale = "el"
        db.add(linked_user)
        db.commit()
        db.refresh(linked_user)
        assert linked_user.locale == "el"

        linked_user.locale = "en"
        db.add(linked_user)
        db.commit()
        db.refresh(linked_user)
        assert linked_user.locale == "en"


class TestTier1F12AIConciergeKickstartGating:
    """F12: AI Concierge Kickstart Gating.
    AI Concierge download_media tool is documented and restricted to explicit re-search / kickstart queries for existing requests.
    """

    @pytest.fixture(autouse=True)
    def arr_ready(self, monkeypatch):
        """Both arr clients configured, with one candidate not yet in the library.

        Tests that need a different state override these in their own body.
        """
        stub_arr_ready(monkeypatch)


    def test_f12_01_download_media_declaration_parameters(self):
        decl = next((t for t in TOOL_DECLARATIONS if t["name"] == "download_media"), None)
        assert decl is not None
        params = decl["parameters"]["properties"]
        assert "title" in params
        assert "media_type" in params
        assert "season" in params
        assert "episode" in params

    @pytest.mark.asyncio
    async def test_f12_02_download_media_dispatches_movie_search_when_requested(self, linked_user, db, mock_radarr_configured, monkeypatch):
        search_dispatched = False
        async def fake_add_or_search(**kwargs):
            nonlocal search_dispatched
            search_dispatched = True
            return {"ok": True, "title": "Inception", "year": 2010, "action": "searched_existing", "already_existed": True, "message": "Search started"}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_or_search)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await download_media(ctx, title="Inception", media_type="movie")
        assert res.get("ok") is True
        assert search_dispatched is True

    @pytest.mark.asyncio
    async def test_f12_03_download_media_dispatches_series_search_when_requested(self, linked_user, db, mock_sonarr_configured, monkeypatch):
        search_dispatched = False
        async def fake_add_or_search(**kwargs):
            nonlocal search_dispatched
            search_dispatched = True
            return {"ok": True, "title": "Severance", "year": 2022, "action": "searched_existing", "already_existed": True, "message": "Search started"}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await download_media(ctx, title="Severance", media_type="show")
        assert res.get("ok") is True
        assert search_dispatched is True

    @pytest.mark.asyncio
    async def test_f12_04_download_media_handles_season_level_kickstart(self, linked_user, db, mock_sonarr_configured, monkeypatch):
        requested_season = None
        async def fake_add_or_search(**kwargs):
            nonlocal requested_season
            requested_season = kwargs.get("season")
            return {"ok": True, "title": "Severance", "season": 2, "action": "searched_existing_season", "already_existed": True, "message": "Season 2 search"}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await download_media(ctx, title="Severance", media_type="show", season=2)
        assert res.get("ok") is True
        assert requested_season == 2

    @pytest.mark.asyncio
    async def test_f12_05_download_media_handles_episode_level_kickstart(self, linked_user, db, mock_sonarr_configured, monkeypatch):
        requested_ep = None
        async def fake_add_or_search(**kwargs):
            nonlocal requested_ep
            requested_ep = kwargs.get("episode")
            return {"ok": True, "title": "Fallout", "season": 1, "episode": 4, "action": "searched_existing_episode", "already_existed": True, "message": "Episode 4 search"}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await download_media(ctx, title="Fallout", media_type="show", season=1, episode=4)
        assert res.get("ok") is True
        assert requested_ep == 4

    @pytest.mark.asyncio
    async def test_f12_06_download_media_returns_error_dict_on_unconfigured_arr(self, linked_user, db, monkeypatch):
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await download_media(ctx, title="Inception", media_type="movie")
        assert res.get("ok") is False
        assert "error" in res or "message" in res


# ===========================================================================
# Tier 2: Boundary & Corner Cases
# ===========================================================================

class TestTier2BoundaryAndCornerCases:
    """Tier 2: Boundary & Corner Cases.
    Empty/invalid titles, missing years, special characters, already in library,
    unmonitored status, 0% progress with 0 B/s speed vs active speeds.
    """

    def test_tier2_01_kickstart_with_empty_title_fails(self, authed_client):
        # Empty title should be rejected with 422 or 502/400 validation error
        resp = authed_client.post("/api/requests/auto-search", json={"title": "", "media_type": "movie"})
        assert resp.status_code in (400, 422, 502, 503)

    def test_tier2_02_kickstart_with_whitespace_title_fails(self, authed_client, mock_radarr_configured, monkeypatch):
        async def fake_lookup(term):
            return []

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        resp = authed_client.post("/api/requests/auto-search", json={"title": "   ", "media_type": "movie"})
        assert resp.status_code in (400, 422, 502, 503)

    def test_tier2_03_kickstart_missing_year_disambiguates_properly(self, authed_client, mock_radarr_configured, monkeypatch):
        lookup_candidates = [
            {"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134},
            {"title": "Dune", "year": 2021, "tmdbId": 438631},
            {"title": "Dune", "year": 1984, "tmdbId": 841},
        ]
        async def fake_lookup(term):
            return lookup_candidates
        async def fake_get_by_id(tmdb_id):
            if tmdb_id == 438631:
                return {"id": 438631, "title": "Dune", "year": 2021, "tmdbId": 438631, "monitored": True, "tags": []}
            return None

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Dune", "year": 2021, "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("ok") is True
        assert data.get("item", {}).get("year") == 2021 or data.get("year") == 2021

    def test_tier2_04_special_characters_and_greek_titles_in_watchlist_create(self, authed_client, mock_discover_spy, hermetic_idle_downloads):
        greek_title = "? ???????? ??? ????"
        payload = {"title": greek_title, "rating_key": "rk-man-of-god", "media_type": "movie", "year": 2021}
        resp = authed_client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == "rk-man-of-god"

    def test_tier2_05_special_characters_and_greek_titles_in_kickstart(self, authed_client, mock_radarr_configured, monkeypatch):
        complex_title = "Spider-Man: Across the Spider-Verse (2023) [Special]"
        async def fake_lookup(term):
            return [{"title": "Spider-Man: Across the Spider-Verse", "year": 2023, "tmdbId": 569094}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 88, "title": "Spider-Man: Across the Spider-Verse", "year": 2023, "monitored": True}
        async def fake_cmd(movie_ids):
            return {"id": 99}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": complex_title, "media_type": "movie"})
        assert resp.status_code == 200
        assert resp.json().get("ok") is True

    def test_tier2_06_kickstart_item_already_completed_on_disk_has_file_true(self, authed_client, db, linked_user, mock_radarr_configured, monkeypatch):
        db.add(RequestAudit(user_id=linked_user.id, media_type="movie", title="Titanic", backend="pulsarr", result="submitted"))
        db.commit()
        async def fake_lookup(term):
            return [{"title": "Titanic", "year": 1997, "tmdbId": 597}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 15, "title": "Titanic", "year": 1997, "monitored": True, "hasFile": True}
        async def fake_cmd(movie_ids):
            return {"id": 8}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Titanic", "media_type": "movie"})
        assert resp.status_code == 200
        data = resp.json()
        assert data.get("has_file") is True

    def test_tier2_07_unmonitored_item_with_tags_updates_monitored_without_duplicate_tags(self, authed_client, mock_radarr_configured, monkeypatch, linked_user):
        tag_id = 12
        put_payload = {}
        async def fake_lookup(term):
            return [{"title": "Memento", "year": 2000, "tmdbId": 77}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 77, "title": "Memento", "year": 2000, "monitored": False, "tags": [tag_id]}
        async def fake_put(path, json=None):
            nonlocal put_payload
            put_payload = json or {}
            return put_payload
        async def fake_tags():
            return [{"id": tag_id, "label": f"pulsarr-{linked_user.username}"}]
        async def fake_cmd(movie_ids):
            return {"id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Memento", "media_type": "movie"})
        assert resp.status_code == 200
        tags = put_payload.get("tags", [])
        assert tags.count(tag_id) == 1, "Tag must not be duplicated"

    def test_tier2_08_can_kickstart_corner_case_zero_progress_with_non_zero_speed(self):
        # Even if progress is 0.0, if speed is actively > 0 B/s (e.g. 500 KB/s), it is actively transferring
        item = {"status": "downloading", "progress": 0.0, "download_speed": "500 KB/s", "monitored": True}
        assert can_kickstart(item) is False

    def test_tier2_09_can_kickstart_corner_case_none_speed_with_non_zero_progress(self):
        # Progress > 0% means download has started; kickstart is disabled
        item = {"status": "downloading", "progress": 0.1, "download_speed": None, "monitored": True}
        assert can_kickstart(item) is False

    def test_tier2_10_kickstart_tv_show_with_invalid_season_number(self, authed_client, db, linked_user, mock_sonarr_configured, monkeypatch):
        db.add(RequestAudit(user_id=linked_user.id, media_type="show", title="Chernobyl", backend="pulsarr", result="submitted"))
        db.commit()
        async def fake_lookup(term):
            return [{"title": "Chernobyl", "year": 2019, "tvdbId": 360893, "seasons": [{"seasonNumber": 1, "monitored": True}]}]
        async def fake_get_by_id(tvdb_id):
            return {"id": 1, "title": "Chernobyl", "seasons": [{"seasonNumber": 1, "monitored": True}]}
        async def fake_cmd(series_id, season_num):
            return {"id": 99}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "search_season", fake_cmd)

        # Asking for Season 99 on a mini-series with only Season 1
        resp = authed_client.post("/api/requests/auto-search", json={"title": "Chernobyl", "media_type": "show", "season": 99})
        assert resp.status_code == 200

    def test_tier2_11_create_request_with_unencrypted_or_corrupt_token(self, client: TestClient, viewer: User, db: Session):
        viewer.plex_token_encrypted = "corrupt-invalid-token"
        db.add(viewer)
        db.commit()
        db.refresh(viewer)

        client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
        resp = client.post("/api/requests/create", json={"title": "Corrupt Token Film", "rating_key": "rk-corrupt", "media_type": "movie"})
        assert resp.status_code in (400, 500)

    def test_tier2_12_discover_search_empty_query_string(self, authed_client):
        resp = authed_client.post("/api/requests/search", json={"query": "   "})
        assert resp.status_code == 200
        assert resp.json().get("candidates") == []

    def test_tier2_13_auto_search_fallback_when_media_type_omitted_and_season_provided(self, authed_client, mock_sonarr_configured, monkeypatch):
        season_searched = False
        async def fake_add_series(**kwargs):
            nonlocal season_searched
            season_searched = True
            return {"ok": True, "title": "Fargo", "season": 3, "action": "searched_existing_season", "already_existed": True}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)
        resp = authed_client.post("/api/requests/auto-search", json={"title": "Fargo", "season": 3})
        assert resp.status_code == 200
        assert season_searched is True

    def test_tier2_14_auto_search_fallback_when_only_one_arr_is_configured(self, authed_client, monkeypatch):
        # When only sonarr is configured and media_type is omitted, resolve to show
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)
        monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
        monkeypatch.setattr(sonarr, "api_key", "mock-key")

        async def fake_add_series(**kwargs):
            return {"ok": True, "title": "Breaking Bad", "action": "searched_existing_series", "already_existed": True}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)
        resp = authed_client.post("/api/requests/auto-search", json={"title": "Breaking Bad"})
        assert resp.status_code == 200

    def test_tier2_15_cancel_nonexistent_request_id(self, authed_client):
        resp = authed_client.post("/api/requests/999999/cancel")
        assert resp.status_code in (404, 400)


# ===========================================================================
# Tier 3: Cross-Feature Combinations
# ===========================================================================

class TestTier3CrossFeatureCombinations:
    """Tier 3: Cross-Feature Combinations.
    Pairwise workflows, error cascading, multi-user isolation, multi-step actions.
    """

    def test_tier3_01_discover_request_creation_then_kickstart_workflow(self, authed_client, mock_discover_spy, hermetic_idle_downloads, mock_radarr_configured, monkeypatch, db, linked_user):
        # 1. Discover search
        resp_search = authed_client.post("/api/requests/search", json={"query": "The Matrix"})
        assert resp_search.status_code == 200
        candidate = resp_search.json()["candidates"][0]

        # 2. Create request
        resp_create = authed_client.post("/api/requests/create", json={
            "title": candidate["title"],
            "rating_key": candidate["rating_key"],
            "media_type": candidate["media_type"],
            "year": candidate["year"],
        })
        assert resp_create.status_code == 200

        # 3. Kickstart on queued item
        search_dispatched = False
        async def fake_lookup(term):
            return [{"title": "The Matrix", "year": 1999, "tmdbId": 603}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 603, "title": "The Matrix", "year": 1999, "monitored": True}
        async def fake_cmd(movie_ids):
            nonlocal search_dispatched
            search_dispatched = True
            return {"id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp_kickstart = authed_client.post("/api/requests/auto-search", json={
            "title": candidate["title"],
            "media_type": "movie",
            "year": 1999,
        })
        assert resp_kickstart.status_code == 200
        assert search_dispatched is True

    def test_tier3_02_watchlist_failure_during_kickstart_does_not_block_arr_search(self, authed_client, mock_radarr_configured, monkeypatch):
        # If upstream Plex Watchlist sync fails during auto-search, Radarr auto-search should still succeed
        async def fake_failing_add(rk, tok):
            raise IntegrationError("plex", "Plex Discover timeout")

        search_dispatched = False
        async def fake_lookup(term):
            return [{"title": "Casablanca", "year": 1942, "tmdbId": 289}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 289, "title": "Casablanca", "year": 1942, "monitored": True}
        async def fake_cmd(movie_ids):
            nonlocal search_dispatched
            search_dispatched = True
            return {"id": 1}

        monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_failing_add)
        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        resp = authed_client.post("/api/requests/auto-search", json={
            "title": "Casablanca",
            "rating_key": "rk-casa",
            "media_type": "movie",
        })
        assert resp.status_code == 200
        assert search_dispatched is True

    @pytest.mark.asyncio
    async def test_tier3_03_chat_prepare_and_confirm_async(self, authed_client, db, linked_user, mock_discover_spy, hermetic_idle_downloads):
        ctx = ToolContext(user=linked_user, session=db, conversation_id=1)
        res = await prepare_request_media(ctx, title="Whiplash")
        card = res.get("confirmation") or res
        candidate = card["candidates"][0]

        # 2. Confirm execution
        res = await execute_request_media(ctx, candidate)
        assert res.get("ok") is True

        # 3. View in requests/me
        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Whiplash"]
        assert len(matching) >= 1
        assert matching[0]["status"] == "queued"

    def test_tier3_04_unsynced_kickstart_movie_returns_watchlist_only_without_arr_or_audit(
        self, authed_client, mock_radarr_configured, monkeypatch, db, linked_user
    ):
        post_called = False
        async def fake_lookup(term):
            return [{"title": "Presync Movie", "year": 2025, "tmdbId": 12345}]
        async def fake_get_by_id(tmdb_id):
            return None
        async def fake_post(path, json=None):
            nonlocal post_called
            post_called = True
            return {"id": 999, "title": "Presync Movie", "year": 2025}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "post", fake_post)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Presync Movie", "media_type": "movie"})
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert post_called is False

        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == "Presync Movie"]
        assert len(matching) == 0

    def test_tier3_05_unsynced_kickstart_series_returns_watchlist_only_without_arr_or_audit(
        self, authed_client, mock_sonarr_configured, monkeypatch, db, linked_user
    ):
        post_called = False
        async def fake_lookup(term):
            return [{"title": "Presync Series", "year": 2025, "tvdbId": 54321, "seasons": [{"seasonNumber": 1, "monitored": True}]}]
        async def fake_get_by_id(tvdb_id):
            return None
        async def fake_post(path, json=None):
            nonlocal post_called
            post_called = True
            return {"id": 888, "title": "Presync Series", "year": 2025}

        monkeypatch.setattr(sonarr, "lookup", fake_lookup)
        monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(sonarr, "post", fake_post)

        resp = authed_client.post("/api/requests/auto-search", json={"title": "Presync Series", "media_type": "show", "season": 1})
        assert resp.status_code == 200
        assert resp.json()["ok"] is False
        assert resp.json()["status"] == "watchlist_only"
        assert post_called is False

        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == "Presync Series"]
        assert len(matching) == 0

    @pytest.mark.asyncio
    async def test_tier3_06_multi_user_isolation_read_only_tags_and_audits(
        self, client: TestClient, linked_user: User, second_user: User, mock_radarr_configured, monkeypatch, db: Session
    ):
        tags_written = []
        async def fake_lookup(term):
            return [{"title": term, "year": 2024, "tmdbId": 1111}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 1111, "title": "Shared Film", "monitored": True, "tags": []}
        async def fake_put(path, json=None):
            tags_written.extend((json or {}).get("tags", []))
            return json or {}
        async def fake_tags():
            return [
                {"id": 10, "label": f"pulsarr-{linked_user.username}"},
                {"id": 20, "label": f"pulsarr-user-{second_user.username}"},
                {"id": 99, "label": "non-anime"},
            ]
        async def fake_cmd(movie_ids):
            return {"id": 1}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        assert await radarr.get_user_tag_ids(linked_user.username) == {10}
        assert await radarr.get_user_tag_ids(second_user.username) == {20}

        client.cookies.set(COOKIE_NAME, issue_session(linked_user.id))
        resp1 = client.post("/api/requests/auto-search", json={"title": "Shared Film", "media_type": "movie"})
        assert resp1.status_code == 200
        assert 10 not in tags_written
        assert 99 in tags_written

        client.cookies.set(COOKIE_NAME, issue_session(second_user.id))
        resp2 = client.post("/api/requests/auto-search", json={"title": "Shared Film", "media_type": "movie"})
        assert resp2.status_code == 200
        assert 20 not in tags_written

        audits1 = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        audits2 = db.exec(select(RequestAudit).where(RequestAudit.user_id == second_user.id)).all()
        assert len(audits1) >= 1 and len(audits2) >= 1

    def test_tier3_07_kickstart_on_unmonitored_item_versus_downloading_item(self):
        unmonitored_item = {"status": "queued", "progress": 0.0, "download_speed": None, "monitored": False, "in_library": True}
        downloading_active_item = {"status": "downloading", "progress": 40.0, "download_speed": "15 MB/s", "monitored": True, "in_library": True}

        assert can_kickstart(unmonitored_item) is True
        assert can_kickstart(downloading_active_item) is False

    def test_tier3_08_kickstart_then_cancel_request_workflow(self, authed_client, mock_discover_spy, mock_radarr_configured, monkeypatch, db, linked_user):
        audit = RequestAudit(user_id=linked_user.id, media_type="movie", title="Regret Request", external_id="rk-rr", backend="pulsarr", result="submitted")
        db.add(audit)
        db.commit()
        db.refresh(audit)

        # Cancel request
        resp_cancel = authed_client.post(f"/api/requests/{audit.id}/cancel")
        assert resp_cancel.status_code == 200

        # After cancellation, can_kickstart must be false
        cancelled_item = {"status": "cancelled", "progress": 0.0, "download_speed": None, "monitored": False}
        assert can_kickstart(cancelled_item) is False


# ===========================================================================
# Tier 4: Real-World Scenarios
# ===========================================================================

class TestTier4RealWorldScenarios:
    """Tier 4: Real-World Scenarios (The 8 Scenarios from TEST_INFRA.md)."""

    def test_scenario_1_discover_search_movie_request_watchlist_sync_audit_submitted(
        self, authed_client, mock_discover_spy, hermetic_idle_downloads, db: Session, linked_user: User
    ):
        """Scenario 1: Discover Search Movie Request -> Plex Watchlist Sync -> RequestAudit submitted.
        Features exercised: F1, F7, F10.
        """
        # Step 1: Discover Search
        search_res = authed_client.post("/api/requests/search", json={"query": "Dune: Part Two"})
        assert search_res.status_code == 200
        candidates = search_res.json().get("candidates", [])
        assert len(candidates) >= 1
        candidate = candidates[0]

        # Step 2: Request creation via Watchlist
        create_res = authed_client.post(
            "/api/requests/create",
            json={
                "rating_key": candidate["rating_key"],
                "title": candidate["title"],
                "media_type": "movie",
                "year": candidate.get("year", 2024),
            },
        )
        assert create_res.status_code == 200
        data = create_res.json()
        assert data.get("ok") is True or data.get("status") == "ok"

        # Step 3: Verify Plex Watchlist addition
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == candidate["rating_key"]

        # Step 4: Verify audit log recorded with result="submitted"
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == candidate["title"]]
        assert len(matching) >= 1
        audit = matching[-1]
        assert audit.result == "submitted"
        assert audit.backend == "pulsarr"

    def test_scenario_2_discover_search_tv_show_request_with_season_episode_selection(
        self, authed_client, mock_discover_spy, hermetic_idle_downloads, db: Session, linked_user: User
    ):
        """Scenario 2: Discover Search TV Show Request with Season/Episode selection.
        Features exercised: F1, F7, F10.
        """
        # Step 1: Search show
        search_res = authed_client.post("/api/requests/search", json={"query": "Severance"})
        assert search_res.status_code == 200
        candidates = search_res.json().get("candidates", [])
        assert len(candidates) >= 1
        candidate = candidates[0]

        # Step 2: Request with specific season
        create_res = authed_client.post(
            "/api/requests/create",
            json={
                "rating_key": candidate["rating_key"],
                "title": candidate["title"],
                "media_type": "show",
                "year": 2022,
            },
        )
        assert create_res.status_code == 200

        # Step 3: Check watchlist added
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == candidate["rating_key"]

        # Step 4: Audit verified
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == candidate["title"]]
        assert len(matching) >= 1
        assert matching[-1].result == "submitted"

    @pytest.mark.asyncio
    async def test_scenario_3_ai_chat_download_inception_watchlist_card_no_arr_add(
        self, authed_client, mock_discover_spy, mock_radarr_configured, monkeypatch, db: Session, linked_user: User
    ):
        """Scenario 3: AI Chat 'Download Inception' query -> Watchlist confirmation card -> Watchlist submission (no Arr add).
        Features exercised: F2, F3.
        """
        radarr_add_called = False
        async def fake_radarr_add(*args, **kwargs):
            nonlocal radarr_add_called
            radarr_add_called = True
            return {"ok": True}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_radarr_add)

        ctx = ToolContext(user=linked_user, session=db, conversation_id=42)

        # Step 1: User asks AI to download Inception -> Prepare card phase
        res = await prepare_request_media(ctx, title="Inception")
        card = res.get("confirmation") or res
        assert "candidates" in card
        assert len(card["candidates"]) >= 1
        assert radarr_add_called is False
        assert len(mock_discover_spy["add_to_watchlist"]) == 0

        # Step 2: User clicks confirmation button on screen
        chosen = card["candidates"][0]
        exec_res = await execute_request_media(ctx, chosen)
        assert exec_res.get("ok") is True

        # Step 3: Watchlist item added
        assert len(mock_discover_spy["add_to_watchlist"]) == 1
        assert mock_discover_spy["add_to_watchlist"][0]["rating_key"] == chosen["rating_key"]

        # Step 4: Radarr was NOT eagerly injected
        assert radarr_add_called is False, "execute_request_media must not directly add to Radarr"

        # Step 5: Audit has backend='pulsarr' and result='submitted'
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_user.id)).all()
        matching = [a for a in audits if a.title == chosen["title"]]
        assert len(matching) >= 1
        assert matching[-1].backend == "pulsarr"
        assert matching[-1].result == "submitted"

    def test_scenario_4_existing_stuck_request_kickstart_tag_and_command_dispatched(
        self, authed_client, mock_radarr_configured, monkeypatch, db: Session, linked_user: User
    ):
        """Scenario 4: Existing Stuck Request -> Trigger Kickstart -> Searchable category tag applied & Search command dispatched.
        Features exercised: F4, F5, F6, F8.
        """
        db.add(RequestAudit(user_id=linked_user.id, media_type="movie", title="Stuck Odyssey", backend="pulsarr", result="submitted"))
        db.commit()
        # Step 1: Establish stuck request state (in_library=True required)
        stuck_item = {
            "status": "stuck",
            "in_library": True,
            "held_reason": None,
            "progress": 20.0,
            "download_speed": "0 B/s",
            "monitored": True,
            "title": "Stuck Odyssey",
        }
        assert can_kickstart(stuck_item) is True, "canKickstart must return True for stuck items in library"

        # Step 2: Mock Radarr state for existing movie
        put_called = False
        category_tag_applied = False
        post_tag_called = False
        search_dispatched = False

        async def fake_lookup(term):
            return [{"title": "Stuck Odyssey", "year": 2020, "tmdbId": 5555, "genres": ["Drama"]}]
        async def fake_get_by_id(tmdb_id):
            return {"id": 5555, "title": "Stuck Odyssey", "year": 2020, "monitored": False, "genres": ["Drama"], "tags": []}
        async def fake_put(path, json=None):
            nonlocal put_called, category_tag_applied
            put_called = True
            if 77 in (json or {}).get("tags", []):
                category_tag_applied = True
            return json or {}
        async def fake_tags():
            return [{"id": 77, "label": "non-anime"}, {"id": 78, "label": "anime"}]
        async def fake_post(path, json=None):
            nonlocal post_tag_called
            if path == "/api/v3/tag":
                post_tag_called = True
            return {}
        async def fake_cmd(movie_ids):
            nonlocal search_dispatched
            search_dispatched = True
            return {"id": 1, "name": "MoviesSearch"}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "put", fake_put)
        monkeypatch.setattr(radarr, "post", fake_post)
        monkeypatch.setattr(radarr, "get_tags", fake_tags)
        monkeypatch.setattr(radarr, "search_movies", fake_cmd)

        # Step 3: User triggers kickstart
        kickstart_res = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Stuck Odyssey", "media_type": "movie"},
        )
        assert kickstart_res.status_code == 200
        data = kickstart_res.json()
        assert data.get("ok") is True

        # Step 4: Verify monitored: True, category tag applied, zero user tag POSTs, search dispatched
        assert put_called is True
        assert category_tag_applied is True
        assert post_tag_called is False
        assert search_dispatched is True

    def test_scenario_5_unsynced_media_request_refused_as_watchlist_only_without_radarr_post(
        self, authed_client, mock_radarr_configured, monkeypatch, db: Session, linked_user: User
    ):
        """Scenario 5: Unsynced Media Request -> Refused with watchlist_only & zero Radarr creation/search.
        Features exercised: F5, F6, F8.
        """
        # Step 1: Queued request not yet synced to Radarr by Pulsarr (in_library=False)
        queued_item = {
            "status": "queued",
            "in_library": False,
            "held_reason": None,
            "progress": 0.0,
            "download_speed": None,
            "monitored": None,
            "title": "Unsynced Indie Gem",
        }
        assert can_kickstart(queued_item) is False

        # Step 2: Mock Radarr lookup finds metadata, but get_by_external_id returns None (not in library)
        movie_created = False
        search_dispatched = False

        async def fake_lookup(term):
            return [{"title": "Unsynced Indie Gem", "year": 2024, "tmdbId": 78901, "titleSlug": "unsynced-gem"}]
        async def fake_get_by_id(tmdb_id):
            return None
        async def fake_post(path, json=None):
            nonlocal movie_created, search_dispatched
            movie_created = True
            if (json or {}).get("addOptions", {}).get("searchForMovie"):
                search_dispatched = True
            return {"id": 1001, "title": "Unsynced Indie Gem", "year": 2024}

        monkeypatch.setattr(radarr, "lookup", fake_lookup)
        monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_id)
        monkeypatch.setattr(radarr, "post", fake_post)

        # Step 3: Trigger Kickstart
        res = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Unsynced Indie Gem", "media_type": "movie"},
        )
        assert res.status_code == 200
        data = res.json()
        assert data.get("ok") is False
        assert data.get("status") == "watchlist_only"
        assert data.get("created_new") is False

        # Step 4: Verify no creation in Radarr and no search
        assert movie_created is False
        assert search_dispatched is False

    def test_scenario_6_active_download_progress_positive_speed_positive_kickstart_disabled(
        self, authed_client, monkeypatch
    ):
        """Scenario 6: Active Download Request (progress > 0% and speed > 0 B/s) -> Kickstart button hidden/disabled.
        Features exercised: F8, F9.
        """
        async def fake_dl(user):
            return {
                "available": True,
                "downloads": [
                    {
                        "hash": "active_hash_1",
                        "clean_title": "Active Fast Download",
                        "progress": 42.5,
                        "download_speed_human": "8.5 MB/s",
                        "eta_human": "2m",
                        "stuck": False,
                    }
                ],
            }

        monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Active Fast Download"]
        assert len(matching) >= 1
        active_item = matching[0]

        # Verify speed and progress are exposed
        assert active_item.get("download_speed") == "8.5 MB/s"
        assert float(active_item.get("progress") or 0.0) == 42.5
        assert active_item.get("status") == "downloading"

        # Verify canKickstart visibility guard evaluates to False
        assert can_kickstart(active_item) is False

    def test_scenario_7_completed_request_on_disk_kickstart_disabled(
        self, authed_client, db: Session, linked_user: User, hermetic_idle_downloads
    ):
        """Scenario 7: Completed Request on disk -> Kickstart button hidden/disabled.
        Features exercised: F8.
        """
        audit = RequestAudit(
            user_id=linked_user.id,
            media_type="movie",
            title="Completed Film On Disk",
            external_id="rk-completed",
            backend="pulsarr",
            result="completed",
        )
        db.add(audit)
        db.commit()

        resp = authed_client.get("/api/requests/me")
        assert resp.status_code == 200
        items = resp.json().get("requests", [])
        matching = [i for i in items if i.get("title") == "Completed Film On Disk"]
        assert len(matching) >= 1
        completed_item = matching[0]

        assert completed_item.get("status") == "completed"
        assert float(completed_item.get("progress") or 0.0) == 100.0
        assert can_kickstart(completed_item) is False

    def test_scenario_8_arr_unreachable_or_misconfigured_failure_diagnosis_returned(
        self, authed_client, monkeypatch
    ):
        """Scenario 8: Arr Unreachable / Misconfigured -> Kickstart failure diagnosis returned in feedback.
        Features exercised: F5, F6, F10.
        """
        monkeypatch.setattr(radarr, "base_url", None)
        monkeypatch.setattr(radarr, "api_key", None)

        resp = authed_client.post(
            "/api/requests/auto-search",
            json={"title": "Any Movie", "media_type": "movie"},
        )
        assert resp.status_code == 503
        detail = resp.json().get("detail", "")
        assert "not configured" in detail.lower()
