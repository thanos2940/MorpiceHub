"""Tests for degraded-state propagation across routers and chat tool handlers."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.agent import handlers
from app.agent.handlers import ToolContext, admin_get_server_health, get_download_status
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app import media_requests
from app.models import Role, User
from app.routers import requests as requests_router
from app.routers import status as status_router
from app.security import encrypt_token


# ---------------------------------------------------------------------------
# Requirement 1: GET /api/admin/quotas short-circuit & degraded propagation
# ---------------------------------------------------------------------------


def test_admin_quotas_short_circuits_per_user_fallback_when_bulk_fails(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    u1 = User(
        plex_uuid="uuid-q1",
        plex_user_id="101",
        username="alice",
        role=Role.USER,
        pulsarr_user_id="p-1",
    )
    u2 = User(
        plex_uuid="uuid-q2",
        plex_user_id="102",
        username="bob",
        role=Role.USER,
        pulsarr_user_id="p-2",
    )
    db.add(u1)
    db.add(u2)
    db.commit()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "super-secret-pulsarr-key")
    monkeypatch.setattr(pulsarr, "list_users", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        pulsarr,
        "get_bulk_quota_status",
        AsyncMock(
            side_effect=IntegrationError(
                "pulsarr",
                "HTTP 503: service unavailable (token=super-secret-pulsarr-key)",
                status_code=503,
            )
        ),
    )
    held_mock = AsyncMock(return_value={"movie": 1, "show": 0})
    monkeypatch.setattr(pulsarr, "get_pending_held_count", held_mock)

    resp = as_owner.get("/api/admin/quotas")
    assert resp.status_code == 200
    data = resp.json()

    assert data["configured"] is True
    assert "pulsarr" in data["degraded"]
    assert "503" in data["degraded"]["pulsarr"]
    assert "super-secret-pulsarr-key" not in data["degraded"]["pulsarr"]
    # Zero per-user fallback calls after bulk fetch failed.
    assert held_mock.await_count == 0


def test_admin_quotas_healthy_returns_empty_degraded(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    u1 = User(
        plex_uuid="uuid-q-ok",
        plex_user_id="103",
        username="carol",
        role=Role.USER,
        pulsarr_user_id="p-ok",
    )
    db.add(u1)
    db.commit()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(pulsarr, "list_users", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        pulsarr,
        "get_bulk_quota_status",
        AsyncMock(
            return_value={
                "p-ok": {
                    "movie": {"used": 1, "limit": 5, "pending_held": 0},
                    "show": {"used": 0, "limit": 3, "pending_held": 0},
                }
            }
        ),
    )

    resp = as_owner.get("/api/admin/quotas")
    assert resp.status_code == 200
    data = resp.json()
    assert data["degraded"] == {}


@respx.mock
def test_admin_quotas_http_503_propagates_degraded_with_zero_fanout(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch,
):
    """End-to-end: real PulsarrClient fails fast on bulk 503 with zero per-user fan-out."""
    owner.pulsarr_user_id = "1"
    u1 = User(
        plex_uuid="uuid-e2e-q1",
        plex_user_id="201",
        username="dana",
        role=Role.USER,
        pulsarr_user_id="2",
    )
    u2 = User(
        plex_uuid="uuid-e2e-q2",
        plex_user_id="202",
        username="evan",
        role=Role.USER,
        pulsarr_user_id="3",
    )
    db.add(owner)
    db.add(u1)
    db.add(u2)
    db.commit()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    bulk_route = respx.post("http://pulsarr.test:3003/v1/quota/users/status/bulk").respond(
        status_code=503,
        text="upstream unavailable",
    )
    status_route = respx.get(url__regex=r"http://pulsarr\.test:3003/v1/quota/users/\d+/status").respond(
        status_code=503,
    )
    held_route = respx.get(
        url__regex=r"http://pulsarr\.test:3003/v1/quota/users/\d+/pending-held-count"
    ).respond(status_code=503)

    resp = as_owner.get("/api/admin/quotas")
    assert resp.status_code == 200
    data = resp.json()

    assert data["configured"] is True
    assert "pulsarr" in data["degraded"]
    assert "503" in data["degraded"]["pulsarr"]
    assert bulk_route.call_count == 1
    assert status_route.call_count == 0
    assert held_route.call_count == 0


# ---------------------------------------------------------------------------
# Requirement 5: get_download_status handles available=False and degraded
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_download_status_returns_error_and_escalate_when_unavailable(
    viewer: User,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "reason": "qBittorrent is not responding; Radarr is not responding",
                "downloads": [],
                "degraded": {
                    "qbittorrent": "connection refused",
                    "radarr": "HTTP 502",
                },
            }
        ),
    )

    res = await get_download_status(ToolContext(user=viewer, session=db))
    assert "error" in res
    assert res["available"] is False
    assert "qbittorrent" in res["degraded"]
    assert "radarr" in res["degraded"]
    assert res.get("_options")
    assert any(opt.get("intent") == "escalate" for opt in res["_options"])


@pytest.mark.asyncio
async def test_get_download_status_attaches_degraded_when_partial_and_empty(
    viewer: User,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "total_download_speed_human": "0 B/s",
                "degraded": {"radarr": "HTTP 503"},
            }
        ),
    )

    res = await get_download_status(ToolContext(user=viewer, session=db))
    assert res["degraded"] == {"radarr": "HTTP 503"}
    assert "radarr" in res["note"].lower()
    assert "no active downloads" not in res["note"].lower()


@pytest.mark.asyncio
async def test_get_download_status_attaches_degraded_when_query_not_found(
    viewer: User,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "total_download_speed_human": "0 B/s",
                "degraded": {"sonarr": "timed out"},
            }
        ),
    )
    monkeypatch.setattr(
        "app.integrations.downloads.find_user_download",
        AsyncMock(return_value=None),
    )

    res = await get_download_status(
        ToolContext(user=viewer, session=db),
        query="Dune",
    )
    assert res["found"] is False
    assert res["degraded"] == {"sonarr": "timed out"}
    assert "partially degraded" in res["note"].lower()


# ---------------------------------------------------------------------------
# Requirement 6: admin_get_server_health surfaces degraded map in payload & widget
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_get_server_health_surfaces_degraded_in_payload_and_widget(
    owner: User,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    monkeypatch.setattr(status_router, "_probe_integrations", AsyncMock(return_value={}))
    monkeypatch.setattr(
        status_router,
        "get_arr_health_summary",
        AsyncMock(
            return_value={
                "radarr": [],
                "sonarr": [],
                "degraded": {"radarr": "HTTP 502"},
            }
        ),
    )
    monkeypatch.setattr(status_router, "get_disk_metrics", list)
    monkeypatch.setattr(
        handlers.pulsarr,
        "get_all_pending_approvals",
        AsyncMock(side_effect=IntegrationError("pulsarr", "HTTP 503: down", status_code=503)),
    )
    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "stuck_count": 0,
                "needs_owner_count": 0,
                "downloads": [],
                "degraded": {"qbittorrent": "connection refused"},
            }
        ),
    )

    res = await admin_get_server_health(ToolContext(user=owner, session=db))
    assert "degraded" in res
    assert "pulsarr" in res["degraded"]
    assert "radarr" in res["degraded"]
    assert "qbittorrent" in res["degraded"]

    widget = res["_widgets"][0]
    assert widget["kind"] == "admin_health"
    assert widget["degraded"] == res["degraded"]


# ---------------------------------------------------------------------------
# Requirement 7: routers/requests.py degraded propagation
# ---------------------------------------------------------------------------


def test_leaving_soon_returns_degraded_on_maintainerr_failure(
    as_viewer: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(
        maintainerr,
        "get_leaving_soon",
        AsyncMock(side_effect=IntegrationError("maintainerr", "HTTP 502: bad gateway", status_code=502)),
    )

    resp = as_viewer.get("/api/requests/leaving-soon")
    assert resp.status_code == 200
    data = resp.json()
    assert data["configured"] is True
    assert data["items"] == []
    assert "maintainerr" in data["degraded"]
    assert "502" in data["degraded"]["maintainerr"]


def test_upcoming_returns_partial_data_and_degraded_on_single_service_failure(
    as_viewer: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    monkeypatch.setattr(plex, "get_recently_added", AsyncMock(return_value=[{"title": "Inception"}]))
    monkeypatch.setattr(
        radarr,
        "get_calendar",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 504: timeout", status_code=504)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                {
                    "title": "Pilot",
                    "seasonNumber": 1,
                    "episodeNumber": 1,
                    "airDateUtc": "2026-12-20T00:00:00Z",
                    "hasFile": False,
                    "monitored": True,
                    "series": {"title": "Severance", "year": 2022, "tvdbId": 12345},
                }
            ]
        ),
    )

    resp = as_viewer.get("/api/requests/upcoming")
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["recently_added"]) == 1
    assert len(data["shows_upcoming"]) == 1
    assert data["movies_upcoming"] == []
    assert "radarr" in data["degraded"]
    assert "sonarr" not in data["degraded"]
    assert "plex" not in data["degraded"]


def test_requests_me_returns_degraded_when_upstreams_fail(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = "p-viewer"
    db.add(viewer)
    db.commit()

    media_requests._availability_index_cache.clear()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(
        requests_router,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "downloads": [],
                "degraded": {"qbittorrent": "connection refused"},
            }
        ),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 502: bad gateway", status_code=502)),
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(radarr, "get_library_movies", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        plex_discover,
        "get_watchlist",
        AsyncMock(side_effect=IntegrationError("plex_discover", "HTTP 503: down", status_code=503)),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(side_effect=IntegrationError("pulsarr", "HTTP 500: error", status_code=500)),
    )

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()
    assert "degraded" in data
    assert "qbittorrent" in data["degraded"]
    assert "radarr" in data["degraded"]
    assert "plex_discover" in data["degraded"]
    assert "pulsarr" in data["degraded"]


@respx.mock
def test_requests_me_pulsarr_http_503_propagates_degraded_end_to_end(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    """End-to-end: real PulsarrClient.get_user_limit_summary raises on 503 and populates degraded['pulsarr']."""
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = "42"
    db.add(viewer)
    db.commit()

    media_requests._availability_index_cache.clear()

    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    movie_route = respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "movie"},
    ).respond(status_code=503, text="service unavailable")
    show_route = respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "show"},
    ).respond(status_code=503, text="service unavailable")
    held_route = respx.get("http://pulsarr.test:3003/v1/quota/users/42/pending-held-count").respond(
        status_code=503, text="service unavailable"
    )
    wl_route = respx.get("http://pulsarr.test:3003/v1/users/42/watchlist").respond(
        status_code=503, text="service unavailable"
    )

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()

    assert data["quota"] is None
    assert "pulsarr" in data["degraded"]
    assert "503" in data["degraded"]["pulsarr"]
    # Circuit breaker opens after 3 consecutive 503s, short-circuiting the 4th sub-call.
    total_calls = (
        movie_route.call_count
        + show_route.call_count
        + held_route.call_count
        + wl_route.call_count
    )
    assert total_calls == 3


@respx.mock
def test_requests_me_unlinked_user_pulsarr_lookup_503_propagates_degraded(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    """Unlinked user (no pulsarr_user_id) gets degraded['pulsarr'] when Pulsarr list_users returns 503."""
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()

    media_requests._availability_index_cache.clear()
    pulsarr.breaker.reset()
    pulsarr.list_users.cache_clear()

    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    respx.get("http://pulsarr.test:3003/v1/users/list").respond(
        status_code=503, text="service unavailable"
    )

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()

    assert data["quota"] is None
    assert "pulsarr" in data["degraded"]
    assert "503" in data["degraded"]["pulsarr"]


@respx.mock
def test_requests_me_partial_and_cached_pulsarr_subcall_failure_preserves_quota_and_sets_degraded(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    """Linked user with cached/200 movie quota and 503 on show/held gets surviving quota AND degraded['pulsarr']."""
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = "43"
    db.add(viewer)
    db.commit()

    media_requests._availability_index_cache.clear()
    pulsarr.breaker.reset()
    pulsarr.get_quota_status.cache_clear()
    pulsarr.get_pending_held_count.cache_clear()
    pulsarr.get_user_watchlist.cache_clear()

    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/43/status",
        params={"contentType": "movie"},
    ).respond(json={"quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False}})
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/43/status",
        params={"contentType": "show"},
    ).respond(status_code=503, text="show quota down")
    respx.get("http://pulsarr.test:3003/v1/quota/users/43/pending-held-count").respond(
        status_code=503, text="held count down"
    )
    respx.get("http://pulsarr.test:3003/v1/users/43/watchlist").respond(status_code=404)

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()

    assert data["quota"] is not None
    assert data["quota"]["movie"]["used"] == 2
    assert data["quota"]["movie"]["limit"] == 5
    assert data["quota"]["show"] is None
    assert data["quota"]["degraded"] is True
    assert set(data["quota"]["failed_subcalls"]) == {"show_quota", "pending_held_count"}
    assert "pulsarr" in data["degraded"]
    assert "503" in data["degraded"]["pulsarr"]

    # Second call hits cached movie quota while show/held still fail -> still degraded!
    pulsarr.breaker.reset()
    resp2 = as_viewer.get("/api/requests/me")
    assert resp2.status_code == 200
    data2 = resp2.json()
    assert data2["quota"]["movie"]["used"] == 2
    assert "pulsarr" in data2["degraded"]


@respx.mock
def test_requests_me_pulsarr_all_404_not_marked_degraded(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    """HTTP 404 across all four Pulsarr sub-endpoints means no quota/watchlist configured, not degraded."""
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = "44"
    db.add(viewer)
    db.commit()

    media_requests._availability_index_cache.clear()
    pulsarr.breaker.reset()
    pulsarr.get_quota_status.cache_clear()
    pulsarr.get_pending_held_count.cache_clear()
    pulsarr.get_user_watchlist.cache_clear()

    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/44/status",
        params={"contentType": "movie"},
    ).respond(status_code=404)
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/44/status",
        params={"contentType": "show"},
    ).respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/quota/users/44/pending-held-count").respond(
        status_code=404
    )
    respx.get("http://pulsarr.test:3003/v1/users/44/watchlist").respond(status_code=404)

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()

    assert "pulsarr" not in data["degraded"]
    assert data["quota"]["movie"] is None
    assert data["quota"]["show"] is None
    assert "degraded" not in data["quota"]


def test_requests_search_returns_degraded_on_plex_discover_failure(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(
        plex_discover,
        "search",
        AsyncMock(side_effect=IntegrationError("plex_discover", "HTTP 503: discover down", status_code=503)),
    )

    resp = as_viewer.post("/api/requests/search", json={"query": "Dune"})
    assert resp.status_code == 200
    data = resp.json()
    assert data["candidates"] == []
    assert "plex_discover" in data["degraded"]
    assert "503" in data["degraded"]["plex_discover"]
    assert data["maintenance"] == []


def test_requests_search_returns_maintenance_without_warning_when_plex_discover_paused(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
    caplog,
):
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    db.add(viewer)
    db.commit()

    search_mock = AsyncMock(return_value=[{"rating_key": "1", "title": "Dune"}])
    monkeypatch.setattr(plex_discover, "search", search_mock)

    set_service_maintenance("plex_discover", True)
    try:
        with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
            resp = as_viewer.post("/api/requests/search", json={"query": "Dune"})
    finally:
        set_service_maintenance("plex_discover", False)

    assert resp.status_code == 200
    data = resp.json()
    assert data["candidates"] == []
    assert data["degraded"] == {}
    assert data["maintenance"] == ["plex_discover"]
    assert search_mock.await_count == 0
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


def test_requests_search_returns_maintenance_without_warning_on_service_maintenance_error(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
    caplog,
):
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(
        plex_discover,
        "search",
        AsyncMock(side_effect=ServiceMaintenanceError("plex_discover")),
    )

    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = as_viewer.post("/api/requests/search", json={"query": "Dune"})

    assert resp.status_code == 200
    data = resp.json()
    assert data["candidates"] == []
    assert data["degraded"] == {}
    assert data["maintenance"] == ["plex_discover"]
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.asyncio
async def test_admin_overview_and_server_health_degrade_gracefully_on_disk_oserror(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    from app.routers import admin as admin_router

    healthy_services = {"plex": {"ok": True, "configured": True}}
    healthy_arr = {
        "radarr": [],
        "sonarr": [],
        "degraded": {},
        "status": {"radarr": "healthy", "sonarr": "healthy"},
    }
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(admin_router, "_probe_integrations", AsyncMock(return_value=healthy_services))
    monkeypatch.setattr(status_router, "_probe_integrations", AsyncMock(return_value=healthy_services))
    monkeypatch.setattr(admin_router, "get_arr_health_summary", AsyncMock(return_value=healthy_arr))
    monkeypatch.setattr(status_router, "get_arr_health_summary", AsyncMock(return_value=healthy_arr))

    def _failing_disks():
        raise OSError(5, "Input/output error", "/mnt/private-nas/media")

    monkeypatch.setattr(status_router, "get_disk_metrics", _failing_disks)

    resp = as_owner.get("/api/admin/overview")
    assert resp.status_code == 200
    overview = resp.json()
    assert overview["services"] == healthy_services
    assert overview["arr_health"] == healthy_arr
    assert overview["disks"] == []
    assert "disks" in overview["degraded"]
    assert "Input/output error" in overview["degraded"]["disks"]
    assert "/mnt/private-nas/media" not in overview["degraded"]["disks"]

    tool_res = await admin_get_server_health(ToolContext(user=owner, session=db))
    assert "error" not in tool_res
    assert tool_res["services"] == healthy_services
    assert tool_res["disks"] == []
    assert "disks" in tool_res["degraded"]
    assert "Input/output error" in tool_res["degraded"]["disks"]
    assert "/mnt/private-nas/media" not in tool_res["degraded"]["disks"]

