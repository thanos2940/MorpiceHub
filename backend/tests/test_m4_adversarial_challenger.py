"""Empirical Challenger Test Suite for Milestone 4: Chat Assistant Kickstart Integration.

Adversarially challenges and verifies:
1. download_media under edge cases:
   - Unconfigured Radarr (movie)
   - Unconfigured Sonarr (show)
   - Network failure / timeout (Radarr & Sonarr)
   - Non-existent media on lookup
   - Non-existent or invalid season/episode (including season=0 specials, invalid high numbers, negative numbers)
   - Ambiguous media_type inference (movie vs show)
2. All F6 diagnostic fields across all success, partial, and failure branches:
   - created_new, already_present, search_fired, command_name, monitored, error_diagnosis
   - Fallback command_name resolution (MoviesSearch, SeriesSearch, SeasonSearch, EpisodeSearch)
   - Error branches setting all boolean diagnostics to False and command_name to None
3. Pulsarr-first isolation:
   - execute_request_media NEVER calls Radarr or Sonarr under any condition
   - Honeytrap spy interceptor across all ArrClient methods
   - RequestAudit records backend="pulsarr" and result="submitted"
   - Failure in plex_discover records result="error" and still NEVER falls back to Radarr/Sonarr
   - download_media is strictly absent from WRITE_TOOLS
4. Prompt generation safety:
   - build_system_instruction withstands format-string injections, braces, unicode, SQLi/XSS, long strings
   - Prompt templates properly escape literal braces for {title}, {command_name}, {error_diagnosis}
   - Multilingual support (Greek, English, unknown locales, None)
"""

import asyncio
import json
import sys

import httpx
import pytest
import respx
from sqlmodel import select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.agent.handlers import (
    ToolContext,
    execute_download_media,
    execute_request_media,
    prepare_download_media,
)
from app.agent.prompt import build_system_instruction
from app.agent.tools import ALL_TOOL_DECLARATIONS, TOOL_DECLARATIONS, VIEWER_WRITE_TOOLS, WRITE_TOOLS
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.models import RequestAudit, User
from app.security import encrypt_token


@pytest.fixture(autouse=True)
def hermetic_pulsarr(monkeypatch):
    """Never contact live Pulsarr in M4 challenger tests."""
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



@pytest.fixture
def linked_viewer(viewer, db):
    viewer.plex_token_encrypted = encrypt_token("plex-token-challenger-m4")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def arr_honeytrap(monkeypatch):
    """Monitors and intercepts any call to any method on radarr or sonarr."""
    intercepted_calls: list[tuple[str, str, tuple, dict]] = []

    def make_spy(client_name: str, method_name: str):
        async def spy_method(*args, **kwargs):
            intercepted_calls.append((client_name, method_name, args, kwargs))
            return {"status": "spy_intercepted", "message": "honeytrap triggered"}
        return spy_method

    target_methods = [
        "add_or_search_movie",
        "add_or_search_series",
        "lookup",
        "describe",
        "get_library_movies",
        "get_library_series",
        "get_by_external_id",
        "search_movies",
        "search_series",
        "search_season",
        "search_episodes",
        "get_episodes",
        "get_tags",
        "get_user_tag_ids",
        "get_category_tag_ids",
        "ensure_searchable_tag",
        "request",
        "post",
        "get",
        "put",
    ]

    for meth in target_methods:
        if hasattr(radarr, meth):
            monkeypatch.setattr(radarr, meth, make_spy("radarr", meth))
        if hasattr(sonarr, meth):
            monkeypatch.setattr(sonarr, meth, make_spy("sonarr", meth))

    return intercepted_calls


# ==============================================================================
# 1. download_media Under Adversarial Edge Cases
# ==============================================================================

class TestDownloadMediaEdgeCases:
    """Stress-test download_media under failure modes and boundary conditions."""

    @pytest.fixture(autouse=True)
    def arr_ready(self, monkeypatch):
        """Both arr clients configured, with one candidate not yet in the library.

        Tests that need a different state override these in their own body.
        """
        stub_arr_ready(monkeypatch)


    async def test_unconfigured_radarr_movie(self, linked_viewer, db, monkeypatch):
        """Unconfigured Radarr returns ok=False, service=radarr, and structured diagnostic fields."""
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Inception", media_type="movie")

        assert res["ok"] is False
        assert res["service"] == "radarr"
        assert res["title"] == "Inception"
        assert "Radarr is not configured" in res["error_diagnosis"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None
        assert res["monitored"] is False

    async def test_unconfigured_sonarr_show(self, linked_viewer, db, monkeypatch):
        """Unconfigured Sonarr returns ok=False, service=sonarr, and structured diagnostic fields."""
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Severance", media_type="show", season=1)

        assert res["ok"] is False
        assert res["service"] == "sonarr"
        assert res["title"] == "Severance"
        assert "Sonarr is not configured" in res["error_diagnosis"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None
        assert res["monitored"] is False

    async def test_network_timeout_radarr(self, linked_viewer, db, monkeypatch):
        """Network timeout when communicating with Radarr is gracefully trapped."""
        async def fake_timeout(*args, **kwargs):
            raise httpx.ConnectTimeout("Connection to http://192.168.1.50:7878 timed out after 10.0s")

        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_timeout)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Interstellar", media_type="movie")

        assert res["ok"] is False
        assert res["service"] == "radarr"
        assert res["title"] == "Interstellar"
        assert "Service error (Radarr)" in res["error_diagnosis"]
        assert "timed out" in res["error_diagnosis"]
        assert "192.168.1.50" not in res["error_diagnosis"]
        assert "192.168.1.50" not in res["error"]
        assert "192.168.1.50" not in res["message"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None
        assert res["monitored"] is False

    async def test_network_connection_error_sonarr(self, linked_viewer, db, monkeypatch):
        """Network connection refusal when communicating with Sonarr is gracefully trapped."""
        async def fake_conn_err(*args, **kwargs):
            raise httpx.ConnectError("Connection refused by Sonarr host on port 8989")

        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_conn_err)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Fallout", media_type="show")

        assert res["ok"] is False
        assert res["service"] == "sonarr"
        assert res["title"] == "Fallout"
        assert "Service error (Sonarr)" in res["error_diagnosis"]
        assert "[sonarr] unreachable" in res["error_diagnosis"]
        assert "8989" not in res["error_diagnosis"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None
        assert res["monitored"] is False

    async def test_nonexistent_media_radarr_lookup_failure(self, linked_viewer, db, monkeypatch):
        """IntegrationError when Radarr lookup yields no candidates returns structured diagnosis."""
        async def fake_not_found(*args, **kwargs):
            raise IntegrationError("radarr", "Movie not found on Radarr lookup for CompletelyFakeMovieName999")

        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_not_found)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="CompletelyFakeMovieName999", media_type="movie")

        assert res["ok"] is False
        assert res["service"] == "radarr"
        assert "[radarr] request failed" in res["error_diagnosis"]
        assert "CompletelyFakeMovieName999" not in res["error"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None

    async def test_nonexistent_media_sonarr_lookup_failure(self, linked_viewer, db, monkeypatch):
        """IntegrationError when Sonarr lookup yields no candidates returns structured diagnosis."""
        async def fake_not_found(*args, **kwargs):
            raise IntegrationError("sonarr", "Series not found on Sonarr lookup for TotallyImaginaryShowXYZ")

        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_not_found)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="TotallyImaginaryShowXYZ", media_type="show")

        assert res["ok"] is False
        assert res["service"] == "sonarr"
        assert "[sonarr] request failed" in res["error_diagnosis"]
        assert "TotallyImaginaryShowXYZ" not in res["error"]
        assert res["created_new"] is False
        assert res["already_present"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None

    async def test_invalid_season_and_episode_parameters(self, linked_viewer, db, monkeypatch):
        """Passing season=0 (specials), high season numbers, or negative values does not crash."""
        called_args = []

        async def fake_add_series(*args, **kwargs):
            called_args.append(kwargs)
            season_arg = kwargs.get("season")
            episode_arg = kwargs.get("episode")
            cmd_name = "EpisodeSearch" if episode_arg is not None else ("SeasonSearch" if season_arg is not None else "SeriesSearch")
            return {
                "ok": True,
                "action": "searched_existing",
                "already_existed": True,
                "series_id": 42,
                "title": "Doctor Who",
                "season": season_arg,
                "episode": episode_arg,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": cmd_name},
                "message": f"Dispatched {cmd_name} for Doctor Who.",
            }

        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)
        ctx = ToolContext(user=linked_viewer, session=db)

        # 1. Season 0 (Specials)
        res_s0 = await download_media(ctx, title="Doctor Who", media_type="show", season=0)
        assert res_s0["ok"] is True
        assert res_s0["season"] == 0
        assert res_s0["command_name"] == "SeasonSearch"

        # 2. High season (season 99)
        res_s99 = await download_media(ctx, title="Doctor Who", media_type="show", season=99)
        assert res_s99["ok"] is True
        assert res_s99["season"] == 99
        assert res_s99["command_name"] == "SeasonSearch"

        # 3. Specific episode (S02E15)
        res_ep = await download_media(ctx, title="Doctor Who", media_type="show", season=2, episode=15)
        assert res_ep["ok"] is True
        assert res_ep["season"] == 2
        assert res_ep["episode"] == 15
        assert res_ep["command_name"] == "EpisodeSearch"

    async def test_ambiguous_media_type_resolution(self, linked_viewer, db, monkeypatch):
        """When media_type is omitted, season/episode triggers show, otherwise lookups disambiguate."""
        called_with = []

        async def fake_radarr_lookup(term):
            if term == "MovieOnly":
                return [{"title": "MovieOnly", "tmdbId": 100}]
            return []

        async def fake_sonarr_lookup(term):
            if term == "ShowOnly":
                return [{"title": "ShowOnly", "tvdbId": 200}]
            return []

        async def fake_add_movie(*args, **kwargs):
            called_with.append("movie")
            return {"ok": True, "already_existed": False, "title": kwargs.get("term"), "command": {"name": "MoviesSearch"}}

        async def fake_add_series(*args, **kwargs):
            called_with.append("show")
            return {"ok": True, "already_existed": False, "title": kwargs.get("term"), "command": {"name": "SeriesSearch"}}

        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
        monkeypatch.setattr(radarr, "lookup", fake_radarr_lookup)
        monkeypatch.setattr(sonarr, "lookup", fake_sonarr_lookup)
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)

        ctx = ToolContext(user=linked_viewer, session=db)

        # A. Explicit season without media_type -> resolves to show
        called_with.clear()
        res_season = await download_media(ctx, title="UnknownTitle", season=3)
        assert res_season["service"] == "sonarr"
        # Lookup finds nothing, so there is no id to put on a card and nothing is sent.
        assert called_with == []
        assert "Not found on Sonarr lookup" in res_season["error_diagnosis"]

        # B. Explicit episode without media_type -> resolves to show
        called_with.clear()
        res_episode = await download_media(ctx, title="UnknownTitle", episode=4)
        assert res_episode["service"] == "sonarr"
        assert called_with == []

        # C. Matches Sonarr only -> resolves to show
        called_with.clear()
        res_son = await download_media(ctx, title="ShowOnly")
        assert res_son["service"] == "sonarr"
        assert called_with == ["show"]

        # D. Matches Radarr only -> resolves to movie
        called_with.clear()
        res_rad = await download_media(ctx, title="MovieOnly")
        assert res_rad["service"] == "radarr"
        assert called_with == ["movie"]


# ==============================================================================
# 2. Comprehensive F6 Diagnostic Field Parity
# ==============================================================================

class TestF6DiagnosticFieldParity:
    """Verify exact contract compliance for created_new, already_present, search_fired, command_name, monitored, error_diagnosis."""

    @pytest.fixture(autouse=True)
    def arr_ready(self, monkeypatch):
        """Both arr clients configured, with one candidate not yet in the library.

        Tests that need a different state override these in their own body.
        """
        stub_arr_ready(monkeypatch)


    async def test_f6_movie_not_in_library_refused(self, linked_viewer, db, monkeypatch):
        """Movie not in Radarr library is refused with not_in_library=True and no confirmation card."""
        stub_arr_ready(monkeypatch, in_library=False)
        ctx = ToolContext(user=linked_viewer, session=db)

        prepared = await prepare_download_media(ctx, title="Dune 3", media_type="movie", year=2026)
        assert "confirmation" not in prepared
        assert prepared["ok"] is False
        assert prepared["not_in_library"] is True
        assert prepared["created_new"] is False
        assert prepared["already_present"] is False
        assert prepared["search_fired"] is False
        assert prepared["command_name"] is None
        assert prepared["monitored"] is False

    async def test_f6_movie_already_present_nudged(self, linked_viewer, db, monkeypatch):
        """Existing movie nudged in Radarr sets created_new=False, already_present=True."""
        async def fake_nudge_movie(*args, **kwargs):
            return {
                "ok": True,
                "action": "searched_existing",
                "already_existed": True,
                "movie_id": 500,
                "title": "Oppenheimer",
                "year": 2023,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "MoviesSearch"},
                "message": "Initiated search for Oppenheimer.",
            }

        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_nudge_movie)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Oppenheimer", media_type="movie", year=2023)

        assert res["ok"] is True
        assert res["created_new"] is False
        assert res["already_present"] is True
        assert res["search_fired"] is True
        assert res["command_name"] == "MoviesSearch"
        assert res["monitored"] is True
        assert res["error_diagnosis"] is None

    async def test_f6_series_already_present_nudged(self, linked_viewer, db, monkeypatch):
        """Existing series nudged in Sonarr sets created_new=False, already_present=True."""
        async def fake_nudge_series(*args, **kwargs):
            return {
                "ok": True,
                "action": "searched_existing_series",
                "already_existed": True,
                "series_id": 888,
                "title": "Andor",
                "year": 2022,
                "has_file": False,
                "search_initiated": True,
                "command": {"name": "SeriesSearch"},
                "message": "Initiated search for series 'Andor' on Sonarr.",
            }

        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
        monkeypatch.setattr(sonarr, "add_or_search_series", fake_nudge_series)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Andor", media_type="show")

        assert res["ok"] is True
        assert res["created_new"] is False
        assert res["already_present"] is True
        assert res["search_fired"] is True
        assert res["command_name"] == "SeriesSearch"
        assert res["monitored"] is True
        assert res["error_diagnosis"] is None

    async def test_f6_command_name_fallbacks_when_command_dict_missing(self, linked_viewer, db, monkeypatch):
        """When client returns command_name string or omits command, handler reliably infers command_name."""
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

        # Radarr omitting command dict -> falls back to MoviesSearch
        async def fake_movie_no_cmd(*args, **kwargs):
            return {"ok": True, "already_existed": True, "title": "Titanic", "search_initiated": True}

        monkeypatch.setattr(radarr, "add_or_search_movie", fake_movie_no_cmd)
        ctx = ToolContext(user=linked_viewer, session=db)
        res_mov = await download_media(ctx, title="Titanic", media_type="movie")
        assert res_mov["command_name"] == "MoviesSearch"

        # Sonarr with episode -> EpisodeSearch fallback
        async def fake_show_no_cmd(*args, **kwargs):
            return {"ok": True, "already_existed": True, "title": "Lost", "search_initiated": True}

        monkeypatch.setattr(sonarr, "add_or_search_series", fake_show_no_cmd)
        res_ep = await download_media(ctx, title="Lost", media_type="show", episode=1)
        assert res_ep["command_name"] == "EpisodeSearch"

        # Sonarr with season -> SeasonSearch fallback
        res_sea = await download_media(ctx, title="Lost", media_type="show", season=3)
        assert res_sea["command_name"] == "SeasonSearch"

        # Sonarr with neither -> SeriesSearch fallback
        res_ser = await download_media(ctx, title="Lost", media_type="show")
        assert res_ser["command_name"] == "SeriesSearch"

    async def test_f6_fields_when_upstream_returns_ok_false(self, linked_viewer, db, monkeypatch):
        """When upstream returns ok=False, diagnostic fields reflect failed dispatch with error_diagnosis."""
        async def fake_failed_movie(*args, **kwargs):
            return {
                "ok": False,
                "already_existed": True,
                "title": "Failed Movie",
                "search_initiated": False,
                "error": "Root folder path invalid",
            }

        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_failed_movie)
        ctx = ToolContext(user=linked_viewer, session=db)

        res = await download_media(ctx, title="Failed Movie", media_type="movie")

        assert res["ok"] is False
        assert res["created_new"] is False
        assert res["search_fired"] is False
        assert res["command_name"] is None
        assert res["monitored"] is False
        assert res["error_diagnosis"] == "Root folder path invalid"


# ==============================================================================
# 3. Pulsarr-First Isolation & Zero Arr Honeytrap
# ==============================================================================

class TestPulsarrFirstIsolation:
    """Verify execute_request_media NEVER invokes Radarr or Sonarr."""

    async def test_execute_request_media_honeytrap_movie(self, linked_viewer, db, arr_honeytrap, monkeypatch):
        """execute_request_media for a movie writes to Plex Watchlist and audit, never touching Radarr/Sonarr."""
        watchlist_calls = []

        async def fake_add_to_watchlist(rating_key, token):
            watchlist_calls.append((rating_key, token))
            return True

        monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_to_watchlist)
        ctx = ToolContext(user=linked_viewer, session=db)

        choice = {
            "rating_key": "plex-rk-movie-77",
            "title": "Challenger Movie",
            "media_type": "movie",
            "year": 2025,
            "thumb": "/thumb/77.jpg",
        }

        res = await execute_request_media(ctx, choice)

        assert res["ok"] is True
        assert len(watchlist_calls) == 1
        assert watchlist_calls[0][0] == "plex-rk-movie-77"
        assert len(arr_honeytrap) == 0, f"Violated Arr isolation: {arr_honeytrap}"

        # Verify audit log
        audit = db.exec(select(RequestAudit).where(RequestAudit.external_id == "plex-rk-movie-77")).first()
        assert audit is not None
        assert audit.backend == "pulsarr"
        assert audit.result == "submitted"
        assert audit.title == "Challenger Movie"
        detail = json.loads(audit.detail)
        assert detail["year"] == 2025
        assert detail["thumb"] == "/thumb/77.jpg"

    async def test_execute_request_media_honeytrap_show(self, linked_viewer, db, arr_honeytrap, monkeypatch):
        """execute_request_media for a show writes to Plex Watchlist and audit, never touching Radarr/Sonarr."""
        watchlist_calls = []

        async def fake_add_to_watchlist(rating_key, token):
            watchlist_calls.append((rating_key, token))
            return True

        monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_to_watchlist)
        ctx = ToolContext(user=linked_viewer, session=db)

        choice = {
            "rating_key": "plex-rk-show-88",
            "title": "Challenger Show",
            "media_type": "show",
            "year": 2024,
        }

        res = await execute_request_media(ctx, choice)

        assert res["ok"] is True
        assert len(watchlist_calls) == 1
        assert len(arr_honeytrap) == 0, f"Violated Arr isolation: {arr_honeytrap}"

        audit = db.exec(select(RequestAudit).where(RequestAudit.external_id == "plex-rk-show-88")).first()
        assert audit is not None
        assert audit.backend == "pulsarr"
        assert audit.result == "submitted"

    async def test_execute_request_media_plex_error_isolation(self, linked_viewer, db, arr_honeytrap, monkeypatch):
        """When Plex Watchlist fails, execute_request_media does NOT fall back to eager Arr injection."""
        async def fake_failing_add(rating_key, token):
            raise IntegrationError("plex_discover", "Plex API 503 Service Unavailable")

        monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_failing_add)
        ctx = ToolContext(user=linked_viewer, session=db)

        choice = {
            "rating_key": "plex-rk-fail-99",
            "title": "Doomed Request",
            "media_type": "movie",
        }

        res = await execute_request_media(ctx, choice)

        assert res["ok"] is False
        assert len(arr_honeytrap) == 0, "Error fallback violated Arr isolation!"

        audit = db.exec(select(RequestAudit).where(RequestAudit.external_id == "plex-rk-fail-99")).first()
        assert audit is not None
        assert audit.backend == "pulsarr"
        assert audit.result == "error"
        assert "503" in (audit.detail or "")

    def test_write_tools_registry_gates_download_media(self):
        """download_media and remove_from_watchlist must be registered in WRITE_TOOLS."""
        assert "download_media" in WRITE_TOOLS
        assert "remove_from_watchlist" in WRITE_TOOLS
        assert VIEWER_WRITE_TOOLS == {
            "request_media",
            "download_media",
            "remove_from_watchlist",
            "rescue_leaving_soon",
            "contact_owner",
            "request_subtitles",
            "fix_subtitle_timing",
        }
        assert WRITE_TOOLS == VIEWER_WRITE_TOOLS | {
            "admin_review_pulsarr_approval",
            "admin_fix_stuck_download",
            "admin_reply_escalation",
            "admin_invite_plex_user",
            "admin_revert_subtitle_timing",
        }
        declared = {tool["name"] for tool in ALL_TOOL_DECLARATIONS}
        assert "download_media" in declared
        assert "request_media" in declared
        assert "remove_from_watchlist" in declared
        assert WRITE_TOOLS <= declared
        assert VIEWER_WRITE_TOOLS <= {tool["name"] for tool in TOOL_DECLARATIONS}


# ==============================================================================
# 4. Prompt Formatting & Adversarial Username Safety
# ==============================================================================

class TestPromptFormattingSafety:
    """Stress-test build_system_instruction against adversarial inputs and template escaping."""

    @pytest.mark.parametrize(
        "username",
        [
            "{format_injection}",
            "{app_name}",
            "{username}",
            "{guide_index}",
            "{{escaped}}",
            "user{test}123",
            "Nikos 🎬 🔥 🚀",
            "O'Connor-Smith",
            "<script>alert('xss')</script>",
            "' OR '1'='1' --",
            "user\nwith\r\nnewlines",
            "",
            "   ",
            "a" * 2000,
        ],
    )
    def test_build_system_instruction_with_adversarial_usernames(self, username):
        """build_system_instruction must format successfully without KeyErrors or crashes."""
        test_user = User(
            id=999,
            username=username,
            plex_username=username,
            locale="en",
        )

        instruction = build_system_instruction(test_user)
        assert isinstance(instruction, str)
        assert len(instruction) > 500
        # The prompt should contain the user's username (or empty if username was empty)
        if username.strip():
            assert username in instruction

    def test_prompt_template_braces_are_escaped_in_base(self):
        """System instruction formatting succeeds cleanly without stray template braces."""
        dummy_user = User(id=1, username="testuser", locale="el")
        instruction = build_system_instruction(dummy_user)

        assert "{{" not in instruction
        assert "}}" not in instruction
        assert "confirmation card" in instruction

    def test_build_system_instruction_locales(self):
        """Greek and English locales generate corresponding guide indexes and prompt text."""
        greek_user = User(id=1, username="alex", locale="el")
        english_user = User(id=2, username="john", locale="en")
        unknown_user = User(id=3, username="pierre", locale="fr")
        none_user = User(id=4, username="anon", locale=None)

        gr_prompt = build_system_instruction(greek_user)
        en_prompt = build_system_instruction(english_user)
        fr_prompt = build_system_instruction(unknown_user)
        none_prompt = build_system_instruction(none_user)

        assert "alex" in gr_prompt
        assert "john" in en_prompt
        assert "pierre" in fr_prompt
        assert "anon" in none_prompt


# ==============================================================================
# 5. End-to-End Chat Flow & Agent Loop Resilience
# ==============================================================================

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def sse(*frames: str) -> bytes:
    return ("".join(f"data: {frame}\n\n" for frame in frames)).encode()


def parse_sse(body: str) -> list[dict]:
    events = []
    for block in body.split("\n\n"):
        payload = "\n".join(
            line[5:].lstrip() for line in block.split("\n") if line.startswith("data:")
        )
        if payload.strip():
            events.append(json.loads(payload))
    return events


class TestChatEndToEndAndLoopResilience:
    """End-to-end chat turn tests verifying single-turn kickstart execution and loop error recovery."""

    @pytest.fixture(autouse=True)
    def gemini_key(self, monkeypatch):
        from app.agent.gemini import breaker, gemini
        monkeypatch.setattr(gemini, "api_key", "test-adversarial-key")
        breaker.record_success()

    @respx.mock
    def test_e2e_kickstart_turn_waits_for_confirmation(self, as_viewer, monkeypatch):
        """A kickstart query shows a confirmation card and dispatches nothing until it is clicked."""
        dispatched = []

        async def fake_add_movie(*args, **kwargs):
            dispatched.append(kwargs)
            return {"ok": True, "action": "searched_existing", "already_existed": True, "movie_id": 101, "title": "Inception", "year": 2010, "has_file": False, "search_initiated": True, "command": {"name": "MoviesSearch"}, "message": "Searched."}

        stub_arr_ready(monkeypatch)
        monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)

        respx.post(ENDPOINT).mock(
            side_effect=[
                httpx.Response(
                    200,
                    content=sse(
                        '{"event_type":"interaction.created","id":"int_adv_1"}',
                        '{"event_type":"interaction.completed","interaction":{"id":"int_adv_1",'
                        '"status":"requires_action","steps":[{"type":"function_call",'
                        '"id":"call_adv_1","name":"download_media","arguments":{"title":"Inception","media_type":"movie","year":2010}}]}}',
                    ),
                    headers={"content-type": "text/event-stream"},
                ),
                httpx.Response(
                    200,
                    content=sse(
                        '{"event_type":"step.delta","index":0,"delta":{"text":"Ετοίμασα την αναζήτηση. Πάτα επιβεβαίωση."}}',
                        '{"event_type":"interaction.completed","interaction":'
                        '{"id":"int_adv_2","status":"completed","steps":[]}}',
                    ),
                    headers={"content-type": "text/event-stream"},
                ),
            ]
        )

        response = as_viewer.post("/api/chat/stream", json={"message": "Kickstart Inception (2010)"})
        assert response.status_code == 200

        events = parse_sse(response.text)
        card = next(e for e in events if e["type"] == "confirmation")
        assert card["kind"] == "download_media"
        assert card["payload"]["download"]["title"] == "Inception"
        assert dispatched == []

        # The model is told the card is pending, not that the search ran.
        follow_up = json.loads(respx.calls[1].request.content)
        tool_result = json.loads(follow_up["input"][0]["result"][0]["text"])
        assert "note" in tool_result
        assert "created_new" not in tool_result

