"""Comprehensive coverage for Pulsarr quota/watchlist policies, Arr searchable tags,
read-only user tags, interactive chat widgets & persistence, remove_from_watchlist,
localized confirmation labels, and Gemini May 2026 event/recovery handling.
"""

from __future__ import annotations

import json
import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import subtitles, watchdog
from app.agent import handlers, loop
from app.agent.gemini import Event, GeminiClient, InteractionResult, breaker
from app.agent.handlers import ToolContext
from app.integrations.arr import classify_anime_tag, radarr, sonarr
from app.integrations.discord import discord
from app.integrations.downloads import get_filtered_download_telemetry, user_can_see_media_download
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import ensure_pulsarr_user_id, is_limited_for, pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import Conversation, Message, MessageRole, RequestAudit, Role, User
from app.routers.requests import _resolve_held_reason, build_availability_index
from app.security import COOKIE_NAME, encrypt_token, issue_session


def _clear_all_caches() -> None:
    if hasattr(build_availability_index, "cache_clear"):
        build_availability_index.cache_clear()
    for client, attrs in (
        (
            pulsarr,
            (
                "list_users",
                "get_quota_status",
                "get_pending_held_count",
                "get_user_watchlist",
                "get_approval_requests",
            ),
        ),
        (
            radarr,
            (
                "get_movie",
                "get_by_external_id",
                "get_library_movies",
                "get_tags",
                "get_queue",
                "get_quality_profiles",
                "get_root_folders",
            ),
        ),
        (
            sonarr,
            (
                "get_series",
                "get_by_external_id",
                "get_library_series",
                "get_tags",
                "get_queue",
                "get_quality_profiles",
                "get_root_folders",
            ),
        ),
        (plex, ("search",)),
        (plex_discover, ("search", "get_watchlist")),
        (tautulli, ("get_activity", "get_users")),
        (qbittorrent, ("get_torrents", "get_transfer_info")),
    ):
        for attr in attrs:
            fn = getattr(client, attr, None)
            if fn is not None and hasattr(fn, "cache_clear"):
                fn.cache_clear()


@pytest.fixture(autouse=True)
def hermetic_env(monkeypatch):
    """Ensure no test accidentally hits live services configured in repo .env."""
    _clear_all_caches()
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(plex, "token", None)
    monkeypatch.setattr(tautulli, "base_url", None)
    monkeypatch.setattr(tautulli, "api_key", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(qbittorrent, "username", None)
    monkeypatch.setattr(qbittorrent, "password", None)
    monkeypatch.setattr(omnisub, "base_url", None)
    monkeypatch.setattr(omnisub, "api_key", None)
    monkeypatch.setattr(discord, "webhook_url", None)
    breaker._failures = 0
    breaker._open_until = 0.0
    loop.pending._store.clear()
    yield
    _clear_all_caches()
    loop.pending._store.clear()


@pytest.fixture
def linked_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-nikos-1",
        plex_user_id="puid-nikos-1",
        username="nikos",
        locale="en",
        role=Role.USER,
        plex_token_encrypted=encrypt_token("plex-tok-nikos"),
        tautulli_user_id="42",
        pulsarr_user_id="pul-99",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def authed_client(client: TestClient, linked_user: User) -> TestClient:
    client.cookies.set(COOKIE_NAME, issue_session(linked_user.id or 1))
    return client


def _enable_pulsarr(monkeypatch) -> None:
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")


def _enable_radarr(monkeypatch) -> None:
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")


def _enable_sonarr(monkeypatch) -> None:
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")


def _sse_bytes(*frames: dict | str) -> bytes:
    out = []
    for f in frames:
        payload = json.dumps(f, ensure_ascii=False) if isinstance(f, dict) else f
        out.append(f"data: {payload}\n\n")
    return "".join(out).encode("utf-8")


# ===========================================================================
# 1. Searchable Category Tags (anime / non-anime) & Watchdog Sync
# ===========================================================================


def test_classify_anime_tag_variants():
    assert classify_anime_tag({"genres": ["Anime", "Action"]}, media_type="movie") == "anime"
    assert classify_anime_tag({"genres": ["Drama"], "seriesType": "Anime"}, media_type="show") == "anime"
    assert (
        classify_anime_tag(
            {"genres": ["Animation", "Adventure"], "originalLanguage": {"name": "Japanese"}},
            media_type="movie",
        )
        == "anime"
    )
    assert (
        classify_anime_tag(
            {"genres": ["Animation"], "originalLanguage": "Japanese"},
            media_type="show",
        )
        == "anime"
    )
    assert (
        classify_anime_tag(
            {"genres": ["Animation", "Comedy"], "originalLanguage": {"name": "English"}},
            media_type="movie",
        )
        == "non-anime"
    )
    assert classify_anime_tag({"genres": ["Drama"]}, media_type="movie") == "non-anime"


@respx.mock
async def test_ensure_searchable_tag_attaches_skips_and_handles_missing_tags(monkeypatch):
    _enable_radarr(monkeypatch)
    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[{"id": 10, "label": "anime"}, {"id": 11, "label": "non-anime"}]
    )
    put_route = respx.put("http://radarr.test:7878/api/v3/movie/1").respond(json={"id": 1})

    anime_movie = {"id": 1, "title": "Spirited Away", "genres": ["Animation"], "originalLanguage": {"name": "Japanese"}, "tags": [5]}
    changed = await radarr.ensure_searchable_tag(anime_movie, media_type="movie", update_remote=True)
    assert changed is True
    assert anime_movie["tags"] == [5, 10]
    assert put_route.called

    # Already tagged with anime/non-anime -> returns False, no duplicate PUT
    already = {"id": 2, "title": "Dune", "genres": ["Sci-Fi"], "tags": [11]}
    assert await radarr.ensure_searchable_tag(already, media_type="movie", update_remote=True) is False
    assert put_route.call_count == 1

    # If category tags don't exist in /api/v3/tag -> returns False gracefully
    radarr.get_tags.cache_clear()
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[{"id": 99, "label": "other"}])
    missing_cat = {"id": 3, "title": "Alien", "genres": ["Sci-Fi"], "tags": []}
    assert await radarr.ensure_searchable_tag(missing_cat, media_type="movie", update_remote=False) is False


@respx.mock
async def test_ensure_library_searchable_tags_radarr_and_sonarr_and_watchdog(monkeypatch):
    _enable_radarr(monkeypatch)
    _enable_sonarr(monkeypatch)
    # Explicitly verify Discord is NOT configured yet watchdog still runs searchable tag sync.
    assert discord.configured is False

    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[{"id": 1, "label": "anime"}, {"id": 2, "label": "non-anime"}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {"id": 101, "title": "Monitored No Tag", "monitored": True, "hasFile": True, "genres": ["Drama"], "tags": []},
            {"id": 102, "title": "Missing File Unmonitored", "monitored": False, "hasFile": False, "genres": ["Anime"], "tags": []},
            {"id": 103, "title": "Has File Unmonitored Skip", "monitored": False, "hasFile": True, "genres": ["Drama"], "tags": []},
            {"id": 104, "title": "Already Tagged Skip", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": [2]},
            {"id": 105, "title": "PUT Fails Continues", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []},
        ]
    )
    put_101 = respx.put("http://radarr.test:7878/api/v3/movie/101").respond(json={"id": 101})
    put_102 = respx.put("http://radarr.test:7878/api/v3/movie/102").respond(json={"id": 102})
    put_103 = respx.put("http://radarr.test:7878/api/v3/movie/103").respond(json={"id": 103})
    respx.put("http://radarr.test:7878/api/v3/movie/105").respond(status_code=500)

    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[{"id": 11, "label": "anime"}, {"id": 12, "label": "non-anime"}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {"id": 201, "title": "Show Monitored", "monitored": True, "statistics": {"episodeFileCount": 3}, "seriesType": "anime", "tags": []},
            {"id": 202, "title": "Show No Files", "monitored": False, "statistics": {"episodeFileCount": 0}, "genres": ["Drama"], "tags": []},
            {"id": 203, "title": "Show Unmonitored With Files", "monitored": False, "statistics": {"episodeFileCount": 10}, "genres": ["Drama"], "tags": []},
        ]
    )
    put_201 = respx.put("http://sonarr.test:8989/api/v3/series/201").respond(json={"id": 201})
    put_202 = respx.put("http://sonarr.test:8989/api/v3/series/202").respond(json={"id": 202})
    put_203 = respx.put("http://sonarr.test:8989/api/v3/series/203").respond(json={"id": 203})

    counts = await watchdog.ensure_arr_searchable_tags_once()
    assert counts == {"radarr": 2, "sonarr": 2}
    assert put_101.called and json.loads(put_101.calls.last.request.content)["tags"] == [2]
    assert put_102.called and json.loads(put_102.calls.last.request.content)["tags"] == [1]
    assert put_103.called is False
    assert put_201.called and json.loads(put_201.calls.last.request.content)["tags"] == [11]
    assert put_202.called and json.loads(put_202.calls.last.request.content)["tags"] == [12]
    assert put_203.called is False

    # Watchdog catches Arr outages gracefully and returns 0
    _clear_all_caches()
    respx.get("http://radarr.test:7878/api/v3/tag").respond(status_code=503)
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(status_code=503)
    counts_err = await watchdog.ensure_arr_searchable_tags_once()
    assert counts_err == {"radarr": 0, "sonarr": 0}


# ===========================================================================
# 2. Zero User Tag POSTs & Read-Only User Tag Matching
# ===========================================================================


@respx.mock
async def test_arr_read_only_user_tag_lookup_prefers_pulsarr_user_and_never_posts(monkeypatch):
    _enable_radarr(monkeypatch)
    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[
            {"id": 10, "label": "pulsarr-nikos"},
            {"id": 20, "label": "Pulsarr-User-Nikos"},
            {"id": 30, "label": "pulsarr-alex"},
        ]
    )
    tag_post = respx.post("http://radarr.test:7878/api/v3/tag").respond(status_code=201, json={"id": 99})

    assert await radarr.get_tag_id_for_user("  Nikos ") == 20
    assert await radarr.get_tag_id_for_user("nikos") == 20
    assert await radarr.get_user_tag_ids("nikos") == {10, 20}
    assert await radarr.get_tag_id_for_user("alex") == 30
    assert await radarr.get_user_tag_ids("alex") == {30}
    assert await radarr.get_tag_id_for_user("nobody") is None
    assert await radarr.get_user_tag_ids("nobody") == set()
    assert tag_post.called is False


@respx.mock
async def test_downloads_visibility_and_telemetry_honor_both_user_tag_formats(monkeypatch):
    _enable_radarr(monkeypatch)
    _enable_sonarr(monkeypatch)

    nikos = User(id=1, plex_uuid="u1", plex_user_id="p1", username="nikos", role=Role.USER, plex_token_encrypted="x")
    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[{"id": 5, "label": "pulsarr-user-nikos"}, {"id": 6, "label": "pulsarr-nikos"}, {"id": 9, "label": "pulsarr-bob"}]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[{"id": 15, "label": "pulsarr-nikos"}]
    )

    assert await user_can_see_media_download(nikos, "movie", [5]) is True
    assert await user_can_see_media_download(nikos, "movie", [6]) is True
    assert await user_can_see_media_download(nikos, "movie", [9]) is False
    assert await user_can_see_media_download(nikos, "show", [15]) is True

    # Filtered download telemetry includes items tagged with pulsarr-user-<user> or pulsarr-<user> only
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {"id": 1, "title": "Nikos Modern", "tags": [5]},
            {"id": 2, "title": "Nikos Legacy", "tags": [6]},
            {"id": 3, "title": "Bob Movie", "tags": [9]},
        ]
    )
    respx.get("http://radarr.test:7878/api/v3/queue").respond(
        json={
            "records": [
                {
                    "id": 1001,
                    "movieId": 1,
                    "title": "Nikos.Modern.2025",
                    "movie": {"id": 1, "title": "Nikos Modern", "tags": [5]},
                    "status": "completed",
                    "trackedDownloadStatus": "warning",
                    "trackedDownloadState": "importPending",
                    "statusMessages": [{"title": "Stuck", "messages": ["No files found"]}],
                    "size": 1000,
                    "sizeleft": 0,
                },
                {
                    "id": 1002,
                    "movieId": 2,
                    "title": "Nikos.Legacy.2024",
                    "movie": {"id": 2, "title": "Nikos Legacy", "tags": [6]},
                    "status": "completed",
                    "trackedDownloadStatus": "warning",
                    "trackedDownloadState": "importPending",
                    "statusMessages": [{"title": "Stuck", "messages": ["No files found"]}],
                    "size": 1000,
                    "sizeleft": 0,
                },
                {
                    "id": 1003,
                    "movieId": 3,
                    "title": "Bob.Movie.2025",
                    "movie": {"id": 3, "title": "Bob Movie", "tags": [9]},
                    "status": "completed",
                    "trackedDownloadStatus": "warning",
                    "trackedDownloadState": "importPending",
                    "statusMessages": [{"title": "Stuck", "messages": ["No files found"]}],
                    "size": 1000,
                    "sizeleft": 0,
                },
            ]
        }
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(json=[])
    respx.get("http://sonarr.test:8989/api/v3/queue").respond(json={"records": []})

    telemetry = await get_filtered_download_telemetry(nikos)
    titles = {d["title"] for d in telemetry["downloads"]}
    assert titles == {"Nikos Modern", "Nikos Legacy"}


# ===========================================================================
# 3. Fixed Pulsarr API Endpoints, Payload Parsing & User Resolution
# ===========================================================================


@respx.mock
async def test_pulsarr_fixed_endpoints_and_limit_summary(monkeypatch):
    _enable_pulsarr(monkeypatch)

    users_route = respx.get("http://pulsarr.test:3003/v1/users/list").respond(
        json={"users": [{"id": "pul-42", "name": "Nikos", "plexUuid": "UUID-Match-1"}]}
    )
    quota_movie_route = respx.get(
        "http://pulsarr.test:3003/v1/quota/users/pul-42/status", params={"contentType": "movie"}
    ).respond(
        json={
            "success": True,
            "quotaStatus": {
                "quotaType": "rolling",
                "currentUsage": 3,
                "quotaLimit": 3,
                "exceeded": True,
                "resetDate": "2026-12-01T00:00:00Z",
                "watchlistUsage": 5,
                "watchlistCap": 10,
                "watchlistCapExceeded": False,
            },
        }
    )
    quota_show_route = respx.get(
        "http://pulsarr.test:3003/v1/quota/users/pul-42/status", params={"contentType": "show"}
    ).respond(json={"success": True, "quotaStatus": None})
    held_route = respx.get("http://pulsarr.test:3003/v1/quota/users/pul-42/pending-held-count").respond(
        json={"movieCount": 1, "showCount": 0}
    )
    wl_route = respx.get("http://pulsarr.test:3003/v1/users/pul-42/watchlist").respond(
        json={
            "data": {
                "items": [
                    {
                        "title": "Dune: Part Two",
                        "contentType": "movie",
                        "ratingKey": "rk-dune-2",
                        "status": "quota_exceeded",
                        "thumb": "/dune2.jpg",
                        "year": 2024,
                    },
                    {
                        "title": "Severance",
                        "contentType": "series",
                        "ratingKey": "rk-sev",
                        "status": "synced",
                        "thumb": "https://cdn.example.com/sev.jpg",
                    },
                ]
            }
        }
    )
    approval_route = respx.get("http://pulsarr.test:3003/v1/approval/requests").respond(
        json={
            "requests": [
                {"userId": "pul-42", "contentTitle": "Approval Movie", "contentType": "movie", "ratingKey": "rk-app", "status": "pending"},
                {"userId": "other-user", "contentTitle": "Not Yours", "contentType": "movie", "ratingKey": "rk-other", "status": "pending"},
            ]
        }
    )

    matched = await pulsarr.find_user("wrong-name", plex_uuid="uuid-match-1")
    assert matched is not None and matched["id"] == "pul-42"
    assert users_route.called

    q_movie = await pulsarr.get_quota_status("pul-42", content_type="movie")
    assert q_movie is not None and q_movie["exceeded"] is True
    assert quota_movie_route.called

    # {"success": True, "quotaStatus": None} must collapse cleanly to None
    q_show = await pulsarr.get_quota_status("pul-42", content_type="show")
    assert q_show is None
    assert quota_show_route.called

    held = await pulsarr.get_pending_held_count("pul-42")
    assert held == {"movie": 1, "show": 0}
    assert held_route.called

    wl = await pulsarr.get_user_watchlist("pul-42")
    assert len(wl) == 2 and wl_route.called

    reqs = await pulsarr.get_user_requests("pul-42")
    assert approval_route.called
    assert [r["title"] for r in reqs] == ["Approval Movie", "Dune: Part Two"]

    summary = await pulsarr.get_user_limit_summary("pul-42")
    assert summary["movie_exceeded"] is True
    assert summary["show_exceeded"] is False
    assert summary["any_exceeded"] is True
    assert summary["movie"]["pending_held"] == 1
    assert summary["movie"]["used"] == 3
    assert summary["movie"]["limit"] == 3
    assert summary["watchlist_items"][0]["thumb"] == "https://image.tmdb.org/t/p/w342/dune2.jpg"
    assert summary["watchlist_items"][0]["status"] == "quota_exceeded"
    assert summary["watchlist_items"][1]["media_type"] == "show"
    assert summary["watchlist_items"][1]["status"] == "watchlisted"
    assert len(summary["pending_items"]) == 1
    assert is_limited_for(summary, "movie") is True
    assert is_limited_for(summary, "show") is False


@respx.mock
async def test_pulsarr_limit_summary_and_enrich_normalize_watchlist_statuses(monkeypatch):
    _enable_pulsarr(monkeypatch)
    _enable_radarr(monkeypatch)

    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-norm/status", params={"contentType": "movie"}).respond(
        json={"success": True, "quotaStatus": None}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-norm/status", params={"contentType": "show"}).respond(
        json={"success": True, "quotaStatus": None}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-norm/pending-held-count").respond(
        json={"movieCount": 0, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-norm/watchlist").respond(
        json={
            "data": {
                "items": [
                    {"title": "Missing Status Film", "contentType": "movie", "ratingKey": "rk-missing", "year": 2024},
                    {"title": "Raw Watchlist Film", "contentType": "movie", "ratingKey": "rk-raw", "status": "watchlist", "year": 2024},
                    {"title": "Synced Film", "contentType": "movie", "ratingKey": "rk-synced", "status": "synced", "year": 2024},
                    {"title": "Completed Film", "contentType": "movie", "ratingKey": "rk-done", "status": "completed", "year": 2024},
                    {"title": "Held Film", "contentType": "movie", "ratingKey": "rk-held", "status": "watchlist_cap", "year": 2024},
                ]
            }
        }
    )

    summary = await pulsarr.get_user_limit_summary("pul-norm")
    statuses_by_title = {item["title"]: item["status"] for item in summary["watchlist_items"]}
    assert statuses_by_title == {
        "Missing Status Film": "watchlisted",
        "Raw Watchlist Film": "watchlisted",
        "Synced Film": "watchlisted",
        "Completed Film": "available",
        "Held Film": "watchlist_cap",
    }

    # Verify _enrich_watchlist_items normalizes raw tokens and promotes on-server non-held items
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {"id": 1, "title": "On Server Watchlist", "year": 2024, "tmdbId": 1001, "hasFile": True, "monitored": True},
            {"id": 2, "title": "On Server Synced", "year": 2024, "tmdbId": 1002, "hasFile": True, "monitored": True},
            {"id": 3, "title": "On Server Queued", "year": 2024, "tmdbId": 1003, "hasFile": True, "monitored": True},
            {"id": 4, "title": "On Server Held", "year": 2024, "tmdbId": 1004, "hasFile": True, "monitored": True},
            {"id": 5, "title": "On Server Stuck", "year": 2024, "tmdbId": 1005, "hasFile": True, "monitored": True},
        ]
    )

    enriched = await handlers._enrich_watchlist_items(
        [
            {"title": "On Server Watchlist", "year": 2024, "media_type": "movie", "rating_key": "rk-1", "status": "watchlist"},
            {"title": "On Server Synced", "year": 2024, "media_type": "movie", "rating_key": "rk-2", "status": "synced"},
            {"title": "On Server Queued", "year": 2024, "media_type": "movie", "rating_key": "rk-3", "status": "queued"},
            {"title": "On Server Held", "year": 2024, "media_type": "movie", "rating_key": "rk-4", "status": "pending_approval"},
            {"title": "On Server Stuck", "year": 2024, "media_type": "movie", "rating_key": "rk-5", "status": "stuck"},
            {"title": "Off Server Missing", "year": 2024, "media_type": "movie", "rating_key": "rk-6"},
        ]
    )
    enriched_by_title = {item["title"]: item for item in enriched}
    assert enriched_by_title["On Server Watchlist"]["on_server"] is True
    assert enriched_by_title["On Server Watchlist"]["status"] == "available"
    assert enriched_by_title["On Server Synced"]["on_server"] is True
    assert enriched_by_title["On Server Synced"]["status"] == "available"
    assert enriched_by_title["On Server Queued"]["on_server"] is True
    assert enriched_by_title["On Server Queued"]["status"] == "available"
    assert enriched_by_title["On Server Held"]["on_server"] is True
    assert enriched_by_title["On Server Held"]["status"] == "pending_approval"
    assert enriched_by_title["On Server Stuck"]["on_server"] is True
    assert enriched_by_title["On Server Stuck"]["status"] == "stuck"
    assert enriched_by_title["Off Server Missing"]["on_server"] is False
    assert enriched_by_title["Off Server Missing"]["status"] == "watchlisted"


@respx.mock
async def test_pulsarr_404_fallbacks_and_ensure_pulsarr_user_id_persistence(monkeypatch, db: Session):
    _enable_pulsarr(monkeypatch)
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-404/status", params={"contentType": "movie"}).respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-404/pending-held-count").respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/users/pul-404/watchlist").respond(status_code=404)

    assert await pulsarr.get_quota_status("pul-404", content_type="movie") is None
    assert await pulsarr.get_pending_held_count("pul-404") == {"movie": 0, "show": 0}
    assert await pulsarr.get_user_watchlist("pul-404") == []

    # Lazy DB resolution & caching
    list_route = respx.get("http://pulsarr.test:3003/v1/users/list").respond(
        json={"users": [{"id": 777, "username": "nikos_new"}]}
    )
    u = User(
        plex_uuid="uuid-lazy",
        plex_user_id="puid-lazy",
        username="nikos_new",
        plex_token_encrypted=encrypt_token("tok"),
    )
    db.add(u)
    db.commit()
    db.refresh(u)

    pid = await ensure_pulsarr_user_id(u, db)
    assert pid == "777"
    assert u.pulsarr_user_id == "777"
    assert list_route.call_count == 1

    # Second call uses persisted column without calling Pulsarr
    pid2 = await ensure_pulsarr_user_id(u, db)
    assert pid2 == "777"
    assert list_route.call_count == 1


# ===========================================================================
# 4. Watchlist-Only & Quota-Exceeded Enforcement (API + Agent Handlers)
# ===========================================================================


def test_resolve_held_reason_variants():
    summary_quota = {
        "movie": {"exceeded": True, "watchlist_cap_exceeded": False},
        "movie_exceeded": True,
        "show_exceeded": False,
        "any_exceeded": True,
        "pending_items": [{"title": "Pending Film", "rating_key": "rk1", "status": "quota_exceeded"}],
    }
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title="Pending Film",
            media_type="movie",
            rating_key="rk1",
            limit_summary=summary_quota,
        )
        == "quota_exceeded"
    )
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=True,
            has_file=False,
            title="Pending Film",
            media_type="movie",
            rating_key="rk1",
            limit_summary=summary_quota,
        )
        is None
    )

    summary_cap = {
        "show": {"exceeded": False, "watchlist_cap_exceeded": True},
        "show_exceeded": True,
        "pending_items": [{"title": "Cap Show", "rating_key": "rk2", "status": "held"}],
    }
    assert (
        _resolve_held_reason(
            status_val="submitted",
            in_library=False,
            has_file=False,
            title="Cap Show",
            media_type="show",
            rating_key="rk2",
            limit_summary=summary_cap,
        )
        == "watchlist_cap"
    )

    summary_approval = {
        "movie": {"exceeded": False, "watchlist_cap_exceeded": False},
        "movie_exceeded": False,
        "pending_items": [{"title": "Approval Movie", "rating_key": "rk3", "status": "pending_approval"}],
    }
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title="Approval Movie",
            media_type="movie",
            rating_key="rk3",
            limit_summary=summary_approval,
        )
        == "pending_approval"
    )


@respx.mock
def test_requests_me_and_create_and_auto_search_policy_flows(
    authed_client: TestClient, monkeypatch, db: Session, linked_user: User
):
    _enable_pulsarr(monkeypatch)
    _enable_radarr(monkeypatch)
    monkeypatch.setattr(linked_user, "locale", "el")
    db.add(linked_user)
    db.commit()

    # Pulsarr user pul-99 hit movie limit
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "movie"}).respond(
        json={"quotaStatus": {"currentUsage": 3, "quotaLimit": 3, "exceeded": True, "watchlistCapExceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "show"}).respond(
        json={"quotaStatus": {"currentUsage": 0, "quotaLimit": 2, "exceeded": False, "watchlistCapExceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/pending-held-count").respond(
        json={"movieCount": 1, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-99/watchlist").respond(
        json={
            "data": {
                "items": [
                    {"title": "Blocked Movie", "contentType": "movie", "ratingKey": "rk-blk", "status": "quota_exceeded"}
                ]
            }
        }
    )

    # Radarr knows In-Library Movie, doesn't know Blocked Movie (tmdbId=9999)
    def _radarr_movies(request):
        if request.url.params.get("tmdbId") == "9999":
            return httpx.Response(200, json=[])
        return httpx.Response(
            200,
            json=[{"id": 10, "title": "Synced Film", "tmdbId": 1001, "year": 2023, "monitored": True, "hasFile": False}],
        )

    respx.get("http://radarr.test:7878/api/v3/movie").mock(side_effect=_radarr_movies)
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[{"id": 5, "label": "pulsarr-user-nikos"}])
    respx.get("http://radarr.test:7878/api/v3/queue").respond(json={"records": []})
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Blocked Movie", "year": 2025, "tmdbId": 9999}]
    )
    radarr_post = respx.post("http://radarr.test:7878/api/v3/movie").respond(status_code=201, json={"id": 99})

    async def fake_watchlist(_token):
        return [
            {"rating_key": "rk-blk", "title": "Blocked Movie", "media_type": "movie", "year": 2025},
            {"rating_key": "rk-sync", "title": "Synced Film", "media_type": "movie", "year": 2023},
        ]

    async def fake_add_watchlist(rk, _token):
        return {"ok": True, "rating_key": rk}

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_watchlist)

    # 1) GET /api/requests/me includes quota, in_library, held_reason
    me_resp = authed_client.get("/api/requests/me")
    assert me_resp.status_code == 200
    me_data = me_resp.json()
    assert me_data["quota"]["movie_exceeded"] is True
    by_title = {r["title"]: r for r in me_data["requests"]}
    assert by_title["Synced Film"]["in_library"] is True
    assert by_title["Synced Film"]["held_reason"] is None
    assert by_title["Blocked Movie"]["in_library"] is False
    assert by_title["Blocked Movie"]["held_reason"] == "quota_exceeded"

    # 2) POST /api/requests/create succeeds (watchlist) AND exposes quota_exceeded + localized limit_message
    create_resp = authed_client.post(
        "/api/requests/create",
        json={"rating_key": "rk-new", "title": "New Film", "media_type": "movie", "year": 2026},
    )
    assert create_resp.status_code == 200
    create_data = create_resp.json()
    assert create_data["quota_exceeded"] is True
    assert create_data["quota"]["movie_exceeded"] is True
    assert "όριο αιτημάτων" in create_data["limit_message"]

    # 3) POST /api/requests/auto-search for unsynced movie while capped -> quota_exceeded, zero Radarr POST
    as_resp = authed_client.post(
        "/api/requests/auto-search",
        json={"title": "Blocked Movie", "media_type": "movie"},
    )
    assert as_resp.status_code == 200
    as_data = as_resp.json()
    assert as_data["ok"] is False
    assert as_data["status"] == "quota_exceeded"
    assert as_data["blocked_by_limit"] is True
    assert radarr_post.called is False


@respx.mock
async def test_prepare_download_and_request_media_when_not_in_library_or_limited(
    monkeypatch, db: Session, linked_user: User
):
    _enable_radarr(monkeypatch)
    ctx = ToolContext(user=linked_user, session=db)

    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Future Film", "year": 2025, "tmdbId": 8888}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])

    # Case A: Not in library, not limited -> not_in_library refusal, no confirmation card
    res_unlim = await handlers.prepare_download_media(ctx, title="Future Film", media_type="movie")
    assert res_unlim["ok"] is False
    assert res_unlim["not_in_library"] is True
    assert "confirmation" not in res_unlim

    # Case B: Not in library AND Pulsarr quota exceeded -> blocked_by_limit + quota_watchlist widget
    _enable_pulsarr(monkeypatch)
    _clear_all_caches()
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "movie"}).respond(
        json={"quotaStatus": {"currentUsage": 3, "quotaLimit": 3, "exceeded": True}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "show"}).respond(
        json={"quotaStatus": None}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/pending-held-count").respond(
        json={"movieCount": 1, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-99/watchlist").respond(
        json={"data": {"items": [{"title": "Old Film", "contentType": "movie", "ratingKey": "rk-old", "status": "quota_exceeded"}]}}
    )

    res_lim = await handlers.prepare_download_media(ctx, title="Future Film", media_type="movie")
    assert res_lim["ok"] is False
    assert res_lim["blocked_by_limit"] is True
    assert "confirmation" not in res_lim
    assert len(res_lim["_widgets"]) == 1
    widget = res_lim["_widgets"][0]
    assert widget["kind"] == "quota_watchlist"
    assert widget["limited"] is True
    assert widget["media_type_limited"] == "movie"

    # Case C: prepare_request_media & execute_request_media when limited
    async def fake_search(*_args, **_kwargs):
        return [{"title": "Future Film", "year": 2025, "media_type": "movie", "rating_key": "rk-fut", "thumb": "/x.jpg"}]

    async def fake_add(rk, _token):
        return {"ok": True, "rating_key": rk}

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)

    req_prep = await handlers.prepare_request_media(ctx, title="Future Film", media_type="movie")
    assert req_prep["confirm_button_label"] == "Add to Watchlist"
    assert req_prep["confirmation"]["quota_warning"]["exceeded"] is True
    assert req_prep["confirmation"]["quota_warning"]["used"] == 3
    assert req_prep["confirmation"]["quota_warning"]["limit"] == 3
    assert req_prep["_widgets"][0]["kind"] == "quota_watchlist"

    req_exec = await handlers.execute_request_media(
        ctx, {"rating_key": "rk-fut", "title": "Future Film", "media_type": "movie", "year": 2025}
    )
    assert req_exec["ok"] is True
    assert "reached your request limit" in req_exec["message"]


# ===========================================================================
# 5. remove_from_watchlist Confirmation Flow & Localized Button Labels
# ===========================================================================


@respx.mock
async def test_remove_from_watchlist_prepare_public_payload_and_execute_confirmation(
    monkeypatch, db: Session, linked_user: User
):
    _enable_pulsarr(monkeypatch)
    removed_keys: list[str] = []

    async def fake_watchlist(_token):
        return [
            {"rating_key": "rk-rem", "title": "Old Watchlist Film", "year": 2022, "media_type": "movie", "thumb": "t.jpg"}
        ]

    async def fake_remove(rk, _token):
        removed_keys.append(rk)
        return {"ok": True}

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove)

    wl_route = respx.get("http://pulsarr.test:3003/v1/users/pul-99/watchlist").respond(json={"data": {"items": []}})
    q_route = respx.get(
        "http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "movie"}
    ).respond(json={"quotaStatus": {"currentUsage": 1, "quotaLimit": 3, "exceeded": False}})

    # Prime TTL caches before removal
    await pulsarr.get_user_watchlist("pul-99")
    await pulsarr.get_quota_status("pul-99", content_type="movie")
    assert wl_route.call_count == 1
    assert q_route.call_count == 1

    audit = RequestAudit(
        user_id=linked_user.id or 1,
        media_type="movie",
        title="Old Watchlist Film",
        external_id="rk-rem",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    ctx_en = ToolContext(user=linked_user, session=db, conversation_id=10)
    miss = await handlers.prepare_remove_from_watchlist(ctx_en, title="Does Not Exist")
    assert "error" in miss and miss["watchlist_titles"] == ["Old Watchlist Film"]

    prep = await handlers.prepare_remove_from_watchlist(ctx_en, title="Old Watchlist Film")
    assert prep["confirm_button_label"] == "Remove from Watchlist"
    conf = prep["confirmation"]
    assert conf["kind"] == "remove_from_watchlist"
    assert loop._public_confirmation(conf) == {
        "remove": {
            "title": "Old Watchlist Film",
            "year": 2022,
            "media_type": "movie",
            "rating_key": "rk-rem",
            "thumb": "t.jpg",
        }
    }

    token = loop.pending.add(linked_user.id or 1, 10, conf)
    exec_res = await loop.execute_confirmation(ctx_en, token, choice=None)
    assert exec_res["ok"] is True
    assert exec_res["conversation_id"] == 10
    assert removed_keys == ["rk-rem"]

    # Subsequent reads hit HTTP again because execute_remove_from_watchlist invalidated both caches
    await pulsarr.get_user_watchlist("pul-99")
    await pulsarr.get_quota_status("pul-99", content_type="movie")
    assert wl_route.call_count == 2
    assert q_route.call_count == 2

    db.expire_all()
    assert db.get(RequestAudit, audit.id).result == "cancelled"


@respx.mock
async def test_confirm_button_labels_accurate_in_en_and_el(monkeypatch, db: Session, linked_user: User):
    _enable_radarr(monkeypatch)
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(json=[{"title": "Heat", "year": 1995, "tmdbId": 949}])
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[{"id": 1, "title": "Heat", "tmdbId": 949, "monitored": True}])

    async def fake_discover_search(*_a, **_kw):
        return [{"title": "Heat", "year": 1995, "media_type": "movie", "rating_key": "rk-heat"}]

    async def fake_watchlist(_tok):
        return [{"title": "Heat", "year": 1995, "media_type": "movie", "rating_key": "rk-heat"}]

    async def fake_find_lib(*_a, **_kw):
        return [{"media_type": "movie", "title": "Heat", "year": 1995, "tmdb_id": 949, "tvdb_id": None, "poster": None}]

    async def fake_lookup(*_a, **_kw):
        return {
            "language": "el",
            "episodes": [{"episode": None, "state": "requestable", "origin": "english", "detail": ""}],
        }

    async def fake_lookup_avail(*_a, **_kw):
        return {
            "language": "el",
            "episodes": [{"episode": None, "state": "available", "origin": "ai", "detail": "srt"}],
        }

    monkeypatch.setattr(plex_discover, "search", fake_discover_search)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(subtitles, "find_library_titles", fake_find_lib)

    for locale, expected in (
        (
            "en",
            {
                "download": "Search again",
                "request": "Add to Watchlist",
                "remove": "Remove from Watchlist",
                "owner": "Send to ",
                "sub_req": "Make subtitles",
                "sub_redo": "Translate again",
                "timing": "Fix for everyone",
            },
        ),
        (
            "el",
            {
                "download": "Ψάξε ξανά",
                "request": "Προσθήκη στη Watchlist",
                "remove": "Αφαίρεση από Watchlist",
                "owner": "Αποστολή στον ",
                "sub_req": "Ναι, φτιάξε τους",
                "sub_redo": "Νέα μετάφραση",
                "timing": "Διόρθωση για όλους",
            },
        ),
    ):
        linked_user.locale = locale
        db.add(linked_user)
        db.commit()
        ctx = ToolContext(user=linked_user, session=db)

        assert (await handlers.prepare_download_media(ctx, title="Heat", media_type="movie"))["confirm_button_label"] == expected["download"]
        assert (await handlers.prepare_request_media(ctx, title="Heat", media_type="movie"))["confirm_button_label"] == expected["request"]
        assert (await handlers.prepare_remove_from_watchlist(ctx, title="Heat"))["confirm_button_label"] == expected["remove"]
        assert (await handlers.prepare_contact_owner(ctx, summary="Buffering"))["confirm_button_label"].startswith(expected["owner"])

        monkeypatch.setattr(subtitles, "lookup", fake_lookup)
        assert (await handlers.prepare_request_subtitles(ctx, title="Heat", retranslate=False))["confirm_button_label"] == expected["sub_req"]

        monkeypatch.setattr(subtitles, "lookup", fake_lookup_avail)
        assert (await handlers.prepare_request_subtitles(ctx, title="Heat", retranslate=True))["confirm_button_label"] == expected["sub_redo"]
        assert (await handlers.prepare_fix_subtitle_timing(ctx, title="Heat", direction="early", amount_ms=500))["confirm_button_label"] == expected["timing"]


# ===========================================================================
# 6. Handler Widgets, SSE Widget Streaming, DB Persistence & Hydration
# ===========================================================================


@respx.mock
async def test_handlers_emit_widgets_across_tools(monkeypatch, db: Session, linked_user: User):
    _enable_pulsarr(monkeypatch)
    _enable_radarr(monkeypatch)
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    ctx = ToolContext(user=linked_user, session=db)

    # 1) get_my_requests -> quota_watchlist widget
    respx.get("http://pulsarr.test:3003/v1/approval/requests").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "movie"}).respond(
        json={"quotaStatus": {"currentUsage": 1, "quotaLimit": 3, "exceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/status", params={"contentType": "show"}).respond(
        json={"quotaStatus": None}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-99/pending-held-count").respond(json={"movieCount": 0, "showCount": 0})
    respx.get("http://pulsarr.test:3003/v1/users/pul-99/watchlist").respond(
        json={"data": {"items": [{"title": "Interstellar", "contentType": "movie", "ratingKey": "rk-int", "status": "synced"}]}}
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{"id": 50, "title": "Interstellar", "year": 2014, "tmdbId": 157336, "hasFile": True, "monitored": True}]
    )
    my_req = await handlers.get_my_requests(ctx)
    assert my_req["_widgets"][0]["kind"] == "quota_watchlist"
    assert my_req["_widgets"][0]["items"][0]["on_server"] is True

    # 2) check_media -> media_status widget
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(json=[{"title": "Interstellar", "year": 2014, "tmdbId": 157336}])
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
    respx.get("http://radarr.test:7878/api/v3/queue").respond(json={"records": []})
    cm = await handlers.check_media(ctx, title="Interstellar", media_type="movie")
    assert cm["_widgets"][0]["kind"] == "media_status"
    assert cm["_widgets"][0]["on_server"] is True

    # 3) get_download_status -> downloads widget
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    async def fake_tel(_user):
        return {
            "available": True,
            "total_download_speed_human": "5 MB/s",
            "total_upload_speed_human": "1 MB/s",
            "downloads": [
                {
                    "name": "Interstellar.2014.mkv",
                    "title": "Interstellar",
                    "progress": 64.5,
                    "download_speed_human": "5 MB/s",
                    "upload_speed_human": "1 MB/s",
                    "eta_human": "2m",
                    "state": "downloading",
                    "size_human": "10 GB",
                    "downloaded_human": "6.4 GB",
                    "seeds": 12,
                    "peers": 3,
                    "stuck": False,
                }
            ],
        }

    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", fake_tel)
    dl = await handlers.get_download_status(ctx)
    assert dl["_widgets"][0]["kind"] == "downloads"
    assert dl["_widgets"][0]["items"][0]["progress_percent"] == 64.5

    # 4) get_my_playback -> playback widget with guide_id heuristic
    async def fake_sessions(_tuid):
        return [
            {
                "title": "Dune",
                "player": "Chrome",
                "product": "Plex Web",
                "state": "playing",
                "source_resolution": "4K",
                "stream_resolution": "1080p",
                "diagnosis": {
                    "is_transcoding": True,
                    "severity": "problem",
                    "reasons": ["burning subtitles"],
                    "transcode_speed": 0.8,
                },
            }
        ]

    monkeypatch.setattr(tautulli, "get_user_sessions", fake_sessions)
    pb = await handlers.get_my_playback(ctx)
    assert pb["_widgets"][0]["kind"] == "playback"
    assert pb["_widgets"][0]["guide_id"] == "subtitles"

    # 5) check_subtitles -> subtitles_status widget
    async def fake_sub_find(*_a, **_kw):
        return [{"media_type": "movie", "title": "Interstellar", "year": 2014, "tmdb_id": 157336, "tvdb_id": None, "poster": None}]

    async def fake_sub_lookup(*_a, **_kw):
        return {
            "language": "el",
            "episodes": [{"episode": None, "state": "requestable", "origin": "english", "detail": ""}],
            "summary": {"requestable": 1},
        }

    monkeypatch.setattr(subtitles, "find_library_titles", fake_sub_find)
    monkeypatch.setattr(subtitles, "lookup", fake_sub_lookup)
    cs = await handlers.check_subtitles(ctx, title="Interstellar", media_type="movie")
    assert cs["_widgets"][0]["kind"] == "subtitles_status"
    assert cs["_widgets"][0]["requestable_count"] == 1


@respx.mock
def test_run_turn_streams_deduped_widgets_persists_json_and_hydrates_detail(
    authed_client: TestClient, monkeypatch, db: Session, linked_user: User
):
    conv = Conversation(user_id=linked_user.id or 1, title="Widget Check")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    # Seed an older message without widgets_json to verify default widgets=[]
    legacy_msg = Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Earlier message", widgets_json=None)
    db.add(legacy_msg)
    db.commit()

    from app.agent.gemini import FunctionCall, gemini

    turn_calls: list[list[dict]] = []

    async def fake_dispatch(_ctx, name, _args):
        if name == "check_media":
            return {
                "title": "Dune",
                "on_server": True,
                "_widgets": [{"kind": "media_status", "title": "Dune", "on_server": True}],
            }
        # Duplicate (media_status, Dune) + one distinct widget
        return {
            "requests": [],
            "_widgets": [
                {"kind": "media_status", "title": "Dune", "on_server": True},
                {"kind": "quota_watchlist", "title": "Quota", "limited": False, "items": []},
            ],
        }

    async def fake_stream(user_input=None, **_kwargs):
        if isinstance(user_input, list):
            turn_calls.append(user_input)
            res = InteractionResult(interaction_id="int_w2", status="completed", text="All set.")
            yield Event(kind="text", text="All set.")
            yield Event(kind="complete", result=res)
        else:
            res = InteractionResult(
                interaction_id="int_w1",
                status="requires_action",
                function_calls=[
                    FunctionCall(id="c1", name="check_media", arguments={"title": "Dune"}),
                    FunctionCall(id="c2", name="get_my_requests", arguments={}),
                ],
            )
            yield Event(kind="complete", result=res)

    monkeypatch.setattr(loop, "_dispatch", fake_dispatch)
    monkeypatch.setattr(gemini, "stream", fake_stream)

    resp = authed_client.post(
        "/api/chat/stream",
        json={"message": "Status on Dune?", "conversation_id": conv.id},
    )
    assert resp.status_code == 200

    frames = [
        json.loads(line.removeprefix("data: "))
        for line in resp.text.splitlines()
        if line.startswith("data: ")
    ]
    widget_frames = [f for f in frames if f.get("type") == "widget"]
    assert len(widget_frames) == 2
    assert [(w["widget"]["kind"], w["widget"]["title"]) for w in widget_frames] == [
        ("media_status", "Dune"),
        ("quota_watchlist", "Quota"),
    ]

    # _widgets must be popped before returning function_result_payload to Gemini
    assert len(turn_calls) == 1
    for fn_res in turn_calls[0]:
        assert "_widgets" not in json.dumps(fn_res)

    # DB persistence + conversation detail endpoint hydration
    detail = authed_client.get(f"/api/chat/conversations/{conv.id}").json()
    msgs = detail["messages"]
    assert msgs[0]["widgets"] == []
    assistant_saved = [m for m in msgs if m["role"] == "assistant" and m["content"] == "All set."]
    assert len(assistant_saved) == 1
    assert len(assistant_saved[0]["widgets"]) == 2
    assert assistant_saved[0]["widgets"][0]["kind"] == "media_status"


# ===========================================================================
# 7. Gemini May 2026: thought_signature Filtering, model_output & stale_interaction
# ===========================================================================


@respx.mock
async def test_gemini_filters_thought_signature_and_harvests_model_output():
    client = GeminiClient()
    client.api_key = "test-key"

    respx.post("https://generativelanguage.googleapis.com/v1/interactions").mock(
        return_value=httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=_sse_bytes(
                {"event_type": "interaction.created", "id": "int_may26"},
                {"event_type": "step.start", "index": 0, "step": {"type": "thought_signature"}},
                {"event_type": "step.delta", "index": 0, "delta": {"text": "SECRET_SIG"}},
                {"event_type": "step.delta", "index": 1, "delta": {"type": "thought_summary", "text": "SECRET_SUMMARY"}},
                {
                    "event_type": "interaction.completed",
                    "interaction": {
                        "id": "int_may26",
                        "status": "completed",
                        "steps": [
                            {"type": "thought_signature", "signature": "abc"},
                            {"type": "thought_summary", "text": "internal"},
                            {
                                "type": "model_output",
                                "content": [
                                    {"type": "text", "text": "secret thought", "thought": True},
                                    {"type": "text", "text": "<thought>hidden</thought>Hello Nikos!"},
                                ],
                            },
                        ],
                    },
                },
            ),
        )
    )

    events = [ev async for ev in client.stream(user_input="hi")]
    texts = [e.text for e in events if e.kind == "text"]
    assert texts == ["Hello Nikos!"]
    assert "SECRET_SIG" not in "".join(texts)
    assert "SECRET_SUMMARY" not in "".join(texts)
    final = events[-1]
    assert final.kind == "complete"
    assert final.result.text == "Hello Nikos!"


@respx.mock
async def test_gemini_stale_interaction_does_not_trip_breaker_and_run_turn_retries_once(
    monkeypatch, db: Session, linked_user: User
):
    client = GeminiClient()
    client.api_key = "test-key"

    # Both HTTP 400 and HTTP 404 with previous_interaction_id must emit stale_interaction without incrementing breaker failures
    for code in (400, 404):
        respx.post("https://generativelanguage.googleapis.com/v1/interactions").respond(
            status_code=code, text="Interaction not found"
        )
        events = [
            ev
            async for ev in client.stream(user_input="hi", previous_interaction_id="stale_123")
        ]
        assert len(events) == 1
        assert events[0].kind == "error"
        assert events[0].text == "stale_interaction"
        assert breaker.failures == 0

    # run_turn clears stale gemini_interaction_id, builds May 2026 steps list excluding new message, and retries once
    conv = Conversation(user_id=linked_user.id or 1, title="Stale Test", gemini_interaction_id="stale_id_old")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Previous question"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Previous answer"))
    db.commit()

    seen_calls: list[dict] = []

    async def fake_stream_retry(user_input=None, previous_interaction_id=None, **_kwargs):
        seen_calls.append({"input": user_input, "prev": previous_interaction_id})
        if len(seen_calls) == 1:
            yield Event(kind="error", text="stale_interaction")
        else:
            yield Event(kind="text", text="Recovered reply")
            yield Event(
                kind="complete",
                result=InteractionResult(interaction_id="fresh_id_new", status="completed", text="Recovered reply"),
            )

    monkeypatch.setattr(loop.gemini, "stream", fake_stream_retry)
    ctx = ToolContext(user=linked_user, session=db, conversation_id=conv.id)
    sse_events = [ev async for ev in loop.run_turn(ctx, conv, "Follow up question")]

    assert len(seen_calls) == 2
    assert seen_calls[0]["prev"] == "stale_id_old"
    assert seen_calls[1]["prev"] is None
    steps_input = seen_calls[1]["input"]
    assert isinstance(steps_input, list)
    assert steps_input == [
        {"type": "user_input", "content": [{"type": "text", "text": "Previous question"}]},
        {"type": "model_output", "content": [{"type": "text", "text": "Previous answer"}]},
        {"type": "user_input", "content": [{"type": "text", "text": "Follow up question"}]},
    ]

    assert any(e.get("type") == "text" and e.get("text") == "Recovered reply" for e in sse_events)
    assert conv.gemini_interaction_id == "fresh_id_new"

    # If stale_interaction repeats twice, run_turn stops cleanly with assistant_error (no infinite retry loop)
    conv2 = Conversation(user_id=linked_user.id or 1, title="Double Stale", gemini_interaction_id="stale_twice")
    db.add(conv2)
    db.commit()
    db.refresh(conv2)

    async def fake_double_stale(**_kwargs):
        yield Event(kind="error", text="stale_interaction")

    monkeypatch.setattr(loop.gemini, "stream", fake_double_stale)
    sse_err = [ev async for ev in loop.run_turn(ToolContext(user=linked_user, session=db), conv2, "Hello")]
    assert sse_err == [{"type": "error", "code": "assistant_error"}]


# ===========================================================================
# 8. Parallel Watchlist Enrichment & Full Plex Cache Warming
# ===========================================================================


@respx.mock
async def test_enrich_watchlist_items_warms_all_needed_titles_and_runs_concurrently(monkeypatch):
    import asyncio
    from app.config import settings

    _enable_radarr(monkeypatch)
    _enable_sonarr(monkeypatch)
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-xyz")

    # 10 movies in Radarr (indexed) + 1 show in Sonarr (indexed, matched via "series" -> "show")
    radarr_movies = [
        {
            "id": i,
            "title": f"Indexed Movie {i}",
            "year": 2020,
            "tmdbId": 1000 + i,
            "hasFile": True,
            "monitored": True,
            "images": [{"coverType": "poster", "remoteUrl": f"https://img.test/m{i}.jpg"}],
        }
        for i in range(1, 11)
    ]
    sonarr_shows = [
        {
            "id": 50,
            "title": "Indexed Series",
            "year": 2022,
            "tvdbId": 5000,
            "monitored": True,
            "statistics": {"episodeFileCount": 8},
            "images": [{"coverType": "poster", "remoteUrl": "https://img.test/show.jpg"}],
        }
    ]
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=radarr_movies)
    respx.get("http://sonarr.test:8989/api/v3/series").respond(json=sonarr_shows)

    # Track Plex search HTTP calls and concurrency
    plex_calls: list[str] = []
    in_flight = 0
    max_in_flight = 0

    async def _plex_search(request: httpx.Request) -> httpx.Response:
        nonlocal in_flight, max_in_flight
        query = request.url.params.get("query", "")
        plex_calls.append(query)
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.02)
        in_flight -= 1

        if query.startswith("Indexed Movie "):
            num = query.split()[-1]
            return httpx.Response(
                200,
                json={
                    "MediaContainer": {
                        "Metadata": [{"title": query, "type": "movie", "year": 2020, "ratingKey": f"rk-m-{num}"}]
                    }
                },
            )
        if query == "Indexed Series":
            return httpx.Response(
                200,
                json={
                    "MediaContainer": {
                        "Metadata": [{"title": "Indexed Series", "type": "show", "year": 2022, "ratingKey": "rk-show"}]
                    }
                },
            )
        if query == "Late Plex Hit":
            return httpx.Response(
                200,
                json={
                    "MediaContainer": {
                        "Metadata": [{"title": "Late Plex Hit", "type": "movie", "year": 2024, "ratingKey": "rk-late"}]
                    }
                },
            )
        return httpx.Response(200, json={"MediaContainer": {"Metadata": []}})

    respx.get("http://plex.test:32400/search").mock(side_effect=_plex_search)

    # Build >25 items mixing indexed, padded, "series", duplicates, and unindexed items past index 25
    raw_items: list[dict] = []
    for i in range(1, 11):
        # Pad some indexed movie titles to verify .strip() avoids cache misses
        title_str = f"  Indexed Movie {i}  " if i % 2 == 0 else f"Indexed Movie {i}"
        raw_items.append(
            {
                "title": title_str,
                "year": 2020,
                "media_type": "movie",
                "rating_key": f"wl-m-{i}",
                "status": "pending",
            }
        )
    raw_items.append(
        {
            "title": "  Indexed Series  ",
            "year": 2022,
            "media_type": "series",
            "rating_key": "wl-series",
            "status": "watchlisted",
        }
    )
    # 16 unindexed missing items to push subsequent items past index 25
    for i in range(1, 17):
        raw_items.append(
            {
                "title": f"Unindexed Missing {i}",
                "year": 2023,
                "media_type": "movie",
                "rating_key": f"wl-miss-{i}",
                "status": "watchlisted",
            }
        )
    # Items past index 25 (indices 27, 28, 29): padded Plex-only hit, duplicate of indexed movie, blank title
    raw_items.append(
        {
            "title": "  Late Plex Hit  ",
            "year": 2024,
            "media_type": "movie",
            "rating_key": "wl-late",
            "status": "watchlisted",
        }
    )
    raw_items.append(
        {
            "title": "Indexed Movie 2",
            "year": 2020,
            "media_type": "movie",
            "rating_key": "wl-dup",
            "thumb": "https://custom.test/dup.jpg",
            "status": "quota_exceeded",
        }
    )
    raw_items.append({"title": "   ", "year": None, "media_type": None, "rating_key": None})

    assert len(raw_items) == 30

    enriched = await handlers._enrich_watchlist_items(raw_items)

    # Order and length preserved
    assert len(enriched) == 30
    assert enriched[0]["title"] == "Indexed Movie 1"
    assert enriched[1]["title"] == "Indexed Movie 2"
    assert enriched[1]["on_server"] is True
    assert enriched[1]["status"] == "available"
    assert enriched[1]["thumb"] == "https://img.test/m2.jpg"
    assert enriched[1]["plex_url"] is not None and "rk-m-2" in enriched[1]["plex_url"]

    # "series" normalized to "show" and matched in Sonarr + Plex URL resolved
    assert enriched[10]["title"] == "Indexed Series"
    assert enriched[10]["media_type"] == "show"
    assert enriched[10]["on_server"] is True
    assert enriched[10]["status"] == "available"
    assert enriched[10]["thumb"] == "https://img.test/show.jpg"
    assert enriched[10]["plex_url"] is not None and "rk-show" in enriched[10]["plex_url"]

    # Unindexed item past index 25 found via Plex search and promoted to available
    assert enriched[27]["title"] == "Late Plex Hit"
    assert enriched[27]["on_server"] is True
    assert enriched[27]["status"] == "available"
    assert enriched[27]["plex_url"] is not None and "rk-late" in enriched[27]["plex_url"]

    # Duplicate normalized title keeps custom thumb and non-promoted quota_exceeded status
    assert enriched[28]["title"] == "Indexed Movie 2"
    assert enriched[28]["on_server"] is True
    assert enriched[28]["status"] == "quota_exceeded"
    assert enriched[28]["thumb"] == "https://custom.test/dup.jpg"

    # Whitespace-only title becomes "Unknown" without hitting Plex
    assert enriched[29]["title"] == "Unknown"
    assert enriched[29]["media_type"] == "movie"
    assert enriched[29]["on_server"] is False
    assert enriched[29]["plex_url"] is None

    # Every unique normalized title searched at most once (no padded cache misses, no duplicates)
    assert len(plex_calls) == len(set(plex_calls)) == 28
    assert all(q == q.strip() and q != "" for q in plex_calls)
    assert "Late Plex Hit" in plex_calls
    assert "Indexed Series" in plex_calls
    # Bounded parallel execution (>1 concurrent, <=6 semaphore limit)
    assert 2 <= max_in_flight <= 6


@respx.mock
async def test_enrich_watchlist_items_skips_indexed_plex_warm_when_machine_id_unset(monkeypatch):
    from app.config import settings

    _enable_radarr(monkeypatch)
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "")

    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{"id": 1, "title": "Radarr Film", "year": 2021, "tmdbId": 101, "hasFile": True, "monitored": True}]
    )

    plex_queries: list[str] = []

    def _plex_search(request: httpx.Request) -> httpx.Response:
        q = request.url.params.get("query", "")
        plex_queries.append(q)
        if q == "Late Unindexed":
            return httpx.Response(
                200,
                json={"MediaContainer": {"Metadata": [{"title": "Late Unindexed", "type": "movie", "year": 2024, "ratingKey": "rk-u"}]}},
            )
        return httpx.Response(200, json={"MediaContainer": {"Metadata": []}})

    respx.get("http://plex.test:32400/search").mock(side_effect=_plex_search)

    raw_items = [
        {"title": "  Radarr Film  ", "year": 2021, "media_type": "movie", "rating_key": "rk-r"},
        *[
            {"title": f"Missing {i}", "year": 2023, "media_type": "movie", "rating_key": f"rk-{i}"}
            for i in range(1, 27)
        ],
        {"title": "Late Unindexed", "year": 2024, "media_type": "movie", "rating_key": "rk-late"},
    ]

    enriched = await handlers._enrich_watchlist_items(raw_items)
    assert len(enriched) == 28
    # Radarr-indexed title was NOT searched in Plex and has plex_url=None
    assert "Radarr Film" not in plex_queries
    assert enriched[0]["on_server"] is True
    assert enriched[0]["plex_url"] is None
    # Unindexed item past index 25 was still checked via Plex, with plex_url=None
    assert "Late Unindexed" in plex_queries
    assert enriched[-1]["on_server"] is True
    assert enriched[-1]["plex_url"] is None


@respx.mock
async def test_enrich_watchlist_items_concurrent_fallback_and_exception_isolation(monkeypatch):
    import asyncio
    from app.config import settings
    from app.routers import requests as req_mod

    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-xyz")

    # Simulate warm_plex_lookups failing transiently so enrichment phase runs cold lookups
    async def _failing_warm(_titles):
        raise RuntimeError("warm failed")

    monkeypatch.setattr(req_mod, "warm_plex_lookups", _failing_warm)

    in_flight = 0
    max_in_flight = 0

    async def _plex_search(request: httpx.Request) -> httpx.Response:
        nonlocal in_flight, max_in_flight
        q = request.url.params.get("query", "")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.02)
        in_flight -= 1
        if q == "Boom Film":
            return httpx.Response(500, text="server error")
        return httpx.Response(
            200,
            json={"MediaContainer": {"Metadata": [{"title": q, "type": "movie", "year": 2024, "ratingKey": f"rk-{q}"}]}},
        )

    respx.get("http://plex.test:32400/search").mock(side_effect=_plex_search)

    raw_items = [
        {"title": f"Cold Film {i}", "year": 2024, "media_type": "movie", "rating_key": f"wl-{i}"}
        for i in range(1, 10)
    ]
    raw_items.insert(4, {"title": "Boom Film", "year": 2024, "media_type": "movie", "rating_key": "wl-boom"})

    enriched = await handlers._enrich_watchlist_items(raw_items)
    assert len(enriched) == 10
    assert [it["title"] for it in enriched] == [it["title"] for it in raw_items]
    # Failed item is isolated cleanly
    assert enriched[4]["title"] == "Boom Film"
    assert enriched[4]["on_server"] is False
    assert enriched[4]["plex_url"] is None
    # Healthy items resolved concurrently (bounded to <= 6)
    assert all(enriched[i]["on_server"] is True for i in range(10) if i != 4)
    assert 2 <= max_in_flight <= 6


def _make_user(
    db: Session,
    *,
    username: str,
    plex_id: str,
    pulsarr_user_id: str | None = None,
    role: Role = Role.USER,
    locale: str = "en",
) -> User:
    user = User(
        plex_uuid=plex_id,
        plex_user_id=plex_id,
        username=username,
        role=role,
        pulsarr_user_id=pulsarr_user_id,
        locale=locale,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@respx.mock
async def test_enrich_watchlist_partial_show_live_telemetry_and_plex_url(monkeypatch, db: Session):
    from app.config import settings
    from app.integrations.arr import sonarr

    _enable_radarr(monkeypatch)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")

    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {"id": 1, "title": "Complete Film", "year": 2024, "tmdbId": 5001, "hasFile": True, "monitored": True},
        ]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 10,
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 3, "episodeCount": 10},
            },
            {
                "id": 11,
                "title": "Idle Partial Show",
                "year": 2023,
                "tvdbId": 371981,
                "monitored": True,
                "statistics": {"episodeFileCount": 2, "episodeCount": 8},
            },
            {
                "id": 12,
                "title": "Importing Show",
                "year": 2024,
                "tvdbId": 371982,
                "monitored": True,
                "statistics": {"episodeFileCount": 1, "episodeCount": 6},
            },
            {
                "id": 13,
                "title": "Stuck Show",
                "year": 2024,
                "tvdbId": 371983,
                "monitored": True,
                "statistics": {"episodeFileCount": 1, "episodeCount": 6},
            },
        ]
    )
    respx.get("http://plex.test:32400/search").mock(
        side_effect=lambda req: httpx.Response(
            200,
            json={
                "MediaContainer": {
                    "Metadata": [
                        {
                            "title": req.url.params.get("query", ""),
                            "type": "movie" if req.url.params.get("query") == "Complete Film" else "show",
                            "year": 2022 if req.url.params.get("query") == "Severance" else 2024,
                            "ratingKey": f"rk-{req.url.params.get('query', '').replace(' ', '-')}",
                        }
                    ]
                }
            },
        )
    )

    user = _make_user(db, username="alice", plex_id="plex-alice")
    telemetry_calls: list[dict] = []

    async def _fake_telemetry(u, *, include_tags=False, include_queue_records=False):
        telemetry_calls.append({"user": u.username, "include_queue_records": include_queue_records})
        return {
            "available": True,
            "downloads": [
                {
                    "title": "Severance S02E04",
                    "base_title": "Severance",
                    "media_type": "show",
                    "state": "downloading",
                    "progress": 62.5,
                    "download_speed_human": "11.2 MB/s",
                    "eta_human": "9m",
                    "stuck": False,
                },
                {
                    "title": "Importing Show S01E02",
                    "base_title": "Importing Show",
                    "media_type": "show",
                    "state": "importing",
                    "progress": 100.0,
                    "stuck": False,
                },
                {
                    "title": "Stuck Show S01E02",
                    "base_title": "Stuck Show",
                    "media_type": "show",
                    "state": "stalledDL",
                    "progress": 14.0,
                    "stuck": True,
                    "stuck_reason": "no_disk_space",
                    "stuck_message": "Server disk is full.",
                    "needs_owner": True,
                },
            ],
        }

    monkeypatch.setattr(handlers, "get_filtered_download_telemetry", _fake_telemetry)

    raw_items = [
        {"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "wl-1", "status": "watchlisted"},
        {"title": "Idle Partial Show", "year": 2023, "media_type": "show", "rating_key": "wl-2", "status": "watchlisted"},
        {"title": "Importing Show", "year": 2024, "media_type": "show", "rating_key": "wl-3", "status": "watchlisted"},
        {"title": "Stuck Show", "year": 2024, "media_type": "show", "rating_key": "wl-4", "status": "watchlisted"},
        {"title": "Complete Film", "year": 2024, "media_type": "movie", "rating_key": "wl-5", "status": "watchlisted"},
    ]

    enriched = await handlers._enrich_watchlist_items(raw_items, user=user)
    by_title = {item["title"]: item for item in enriched}

    assert telemetry_calls == [{"user": "alice", "include_queue_records": True}]

    # Partial TV show actively downloading: on_server=True, is_complete=False, status=downloading, Watch on Plex preserved
    sev = by_title["Severance"]
    assert sev["on_server"] is True
    assert sev["is_complete"] is False
    assert sev["status"] == "downloading"
    assert sev["plex_url"] is not None
    assert sev["progress"] == 62.5
    assert sev["download_speed"] == "11.2 MB/s"
    assert sev["eta"] == "9m"

    # Partial TV show with no active download: queued, NEVER available
    idle_partial = by_title["Idle Partial Show"]
    assert idle_partial["on_server"] is True
    assert idle_partial["is_complete"] is False
    assert idle_partial["status"] == "queued"

    # Partial TV show importing
    imp = by_title["Importing Show"]
    assert imp["on_server"] is True
    assert imp["is_complete"] is False
    assert imp["status"] == "importing"
    assert imp["progress"] == 100.0

    # Partial TV show stuck with needs_owner
    stuck = by_title["Stuck Show"]
    assert stuck["on_server"] is True
    assert stuck["is_complete"] is False
    assert stuck["status"] == "stuck"
    assert stuck["stuck_reason"] == "no_disk_space"
    assert stuck["stuck_explanation"] == "Server disk is full."
    assert stuck["needs_owner"] is True

    # Completed movie
    movie = by_title["Complete Film"]
    assert movie["on_server"] is True
    assert movie["is_complete"] is True
    assert movie["status"] == "available"
    assert "progress" not in movie

    # Compact model payload exposes live fields without bloating completed items
    compact = {it["title"]: it for it in handlers._compact_watchlist_for_model(enriched)}
    assert compact["Severance"]["is_complete"] is False
    assert compact["Severance"]["progress"] == 62.5
    assert compact["Severance"]["download_speed"] == "11.2 MB/s"
    assert compact["Severance"]["eta"] == "9m"
    assert compact["Stuck Show"]["stuck_reason"] == "no_disk_space"
    assert compact["Stuck Show"]["stuck_explanation"] == "Server disk is full."
    assert compact["Stuck Show"]["needs_owner"] is True
    assert compact["Complete Film"]["is_complete"] is True
    assert "progress" not in compact["Complete Film"]


@respx.mock
async def test_get_my_requests_over_quota_skips_partial_show_and_selects_complete_movie(
    monkeypatch, db: Session
):
    from app.integrations.arr import sonarr

    _enable_pulsarr(monkeypatch)
    _enable_radarr(monkeypatch)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {"id": 1, "title": "Completed Movie", "year": 2024, "tmdbId": 9001, "hasFile": True, "monitored": True},
        ]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 2,
                "title": "Partial Show",
                "year": 2023,
                "tvdbId": 9002,
                "monitored": True,
                "statistics": {"episodeFileCount": 4, "episodeCount": 10},
            },
        ]
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-oq/requests").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/approval/requests").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-oq/status", params={"contentType": "movie"}).respond(
        json={"success": True, "quotaStatus": {"used": 5, "limit": 5, "remaining": 0, "exceeded": True}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-oq/status", params={"contentType": "show"}).respond(
        json={"success": True, "quotaStatus": {"used": 1, "limit": 2, "remaining": 1, "exceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-oq/pending-held-count").respond(
        json={"movieCount": 0, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-oq/watchlist").respond(
        json={
            "data": {
                "items": [
                    {"title": "Partial Show", "year": 2023, "contentType": "show", "ratingKey": "rk-partial", "status": "watchlist"},
                    {"title": "Completed Movie", "year": 2024, "contentType": "movie", "ratingKey": "rk-done", "status": "watchlist"},
                ]
            }
        }
    )

    async def _fake_telemetry(_u, **_kwargs):
        return {
            "available": True,
            "downloads": [
                {
                    "title": "Partial Show S01E05",
                    "base_title": "Partial Show",
                    "media_type": "show",
                    "state": "downloading",
                    "progress": 40.0,
                    "download_speed_human": "5.0 MB/s",
                    "eta_human": "15m",
                    "stuck": False,
                }
            ],
        }

    monkeypatch.setattr(handlers, "get_filtered_download_telemetry", _fake_telemetry)

    user = _make_user(db, username="overquota", plex_id="plex-oq", pulsarr_user_id="pul-oq", locale="en")
    ctx = ToolContext(user=user, session=db)

    res = await handlers.get_my_requests(ctx)
    options = res.get("_options") or []
    remove_labels = [opt["label"] for opt in options if opt["label"].startswith("Remove ")]
    assert remove_labels == ["Remove Completed Movie"]


@respx.mock
async def test_enrich_watchlist_enforces_user_scoped_download_telemetry(monkeypatch, db: Session):
    from app.integrations.arr import sonarr

    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 100,
                "title": "Shared Show",
                "year": 2024,
                "tvdbId": 77701,
                "monitored": True,
                "statistics": {"episodeFileCount": 1, "episodeCount": 8},
            },
        ]
    )
    # Sonarr queue contains Bob's download (tag 2), NOT Alice's (tag 1)
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[
            {"id": 1, "label": "pulsarr-alice"},
            {"id": 2, "label": "pulsarr-bob"},
        ]
    )
    respx.get("http://sonarr.test:8989/api/v3/queue").respond(
        json={
            "records": [
                {
                    "id": 501,
                    "title": "Shared.Show.S01E02.1080p",
                    "status": "downloading",
                    "trackedDownloadStatus": "ok",
                    "trackedDownloadState": "downloading",
                    "size": 1000,
                    "sizeleft": 400,
                    "timeleft": "00:10:00",
                    "series": {"id": 100, "title": "Shared Show", "year": 2024, "tags": [2]},
                    "episode": {"seasonNumber": 1, "episodeNumber": 2},
                }
            ]
        }
    )

    alice = _make_user(db, username="alice", plex_id="plex-alice-scope")
    bob = _make_user(db, username="bob", plex_id="plex-bob-scope")
    raw = [{"title": "Shared Show", "year": 2024, "media_type": "show", "rating_key": "rk-s", "status": "watchlisted"}]

    alice_enriched = await handlers._enrich_watchlist_items(raw, user=alice)
    assert alice_enriched[0]["on_server"] is True
    assert alice_enriched[0]["is_complete"] is False
    assert alice_enriched[0]["status"] == "queued"
    assert "progress" not in alice_enriched[0]

    bob_enriched = await handlers._enrich_watchlist_items(raw, user=bob)
    assert bob_enriched[0]["status"] == "downloading"
    assert bob_enriched[0]["progress"] == 60.0


@respx.mock
@pytest.mark.parametrize("failure_mode", ["maintenance", "integration_error"])
async def test_get_my_requests_degrades_gracefully_when_telemetry_unavailable(
    monkeypatch, db: Session, failure_mode: str
):
    from app.integrations.arr import sonarr
    from app.integrations.base import IntegrationError, ServiceMaintenanceError

    _enable_pulsarr(monkeypatch)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 20,
                "title": "Partial Maintenance Show",
                "year": 2024,
                "tvdbId": 88801,
                "monitored": True,
                "statistics": {"episodeFileCount": 2, "episodeCount": 10},
            },
        ]
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-deg/requests").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/approval/requests").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-deg/status", params={"contentType": "movie"}).respond(
        json={"success": True, "quotaStatus": {"used": 0, "limit": 5, "remaining": 5, "exceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-deg/status", params={"contentType": "show"}).respond(
        json={"success": True, "quotaStatus": {"used": 1, "limit": 5, "remaining": 4, "exceeded": False}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-deg/pending-held-count").respond(
        json={"movieCount": 0, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-deg/watchlist").respond(
        json={
            "data": {
                "items": [
                    {"title": "Partial Maintenance Show", "year": 2024, "contentType": "show", "ratingKey": "rk-m", "status": "watchlist"},
                ]
            }
        }
    )

    async def _failing_telemetry(_u, **_kwargs):
        if failure_mode == "maintenance":
            raise ServiceMaintenanceError("sonarr")
        raise IntegrationError("qbittorrent", "connection refused")

    monkeypatch.setattr(handlers, "get_filtered_download_telemetry", _failing_telemetry)

    user = _make_user(db, username="deguser", plex_id="plex-deg", pulsarr_user_id="pul-deg", locale="en")
    ctx = ToolContext(user=user, session=db)

    res = await handlers.get_my_requests(ctx)
    assert "error" not in res
    assert res["watchlist"][0]["title"] == "Partial Maintenance Show"
    assert res["watchlist"][0]["on_server"] is True
    assert res["watchlist"][0]["is_complete"] is False
    assert res["watchlist"][0]["status"] == "queued"
    assert "Live download telemetry is temporarily unavailable" in res["note"]
    if failure_mode == "maintenance":
        assert "planned maintenance" in res["note"]
    else:
        assert "degraded" in res


