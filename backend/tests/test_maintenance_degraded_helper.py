"""Unit and endpoint tests for unified maintenance and degraded state handling."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import media_requests, subtitles
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    call_integration,
    set_service_maintenance,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import RequestAudit, User
from app.routers import status as status_router
from app.security import encrypt_token


def _warnings_only(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


# ---------------------------------------------------------------------------
# 1. Shared call_integration helper
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_call_integration_skips_when_in_maintenance_without_warnings(caplog):
    set_service_maintenance("radarr", True)
    fn = AsyncMock(return_value=["should-not-run"])
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    with caplog.at_level(logging.DEBUG):
        outcome = await call_integration(
            "radarr",
            fn,
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            context="Unit test radarr",
        )

    assert outcome.status == "maintenance"
    assert outcome.value == []
    assert fn.await_count == 0
    assert degraded == {}
    assert maintenance == ["radarr"]
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_call_integration_catches_in_flight_maintenance_error_at_debug(caplog):
    fn = AsyncMock(side_effect=ServiceMaintenanceError("sonarr"))
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    with caplog.at_level(logging.DEBUG):
        outcome = await call_integration(
            "sonarr",
            fn,
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            context="Unit test sonarr",
        )

    assert outcome.status == "maintenance"
    assert outcome.value == []
    assert degraded == {}
    assert maintenance == ["sonarr"]
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_call_integration_sanitizes_and_records_real_errors(caplog):
    fn = AsyncMock(
        side_effect=IntegrationError(
            "tautulli",
            "HTTP 503: upstream down (apikey=TOP_SECRET_123)",
            status_code=503,
        )
    )
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    with caplog.at_level(logging.DEBUG):
        outcome = await call_integration(
            "tautulli",
            fn,
            default=None,
            degraded=degraded,
            maintenance=maintenance,
            context="Unit test tautulli",
        )

    assert outcome.status == "degraded"
    assert outcome.value is None
    assert maintenance == []
    assert "tautulli" in degraded
    assert "503" in degraded["tautulli"]
    assert "TOP_SECRET_123" not in degraded["tautulli"]
    assert len(_warnings_only(caplog.records)) == 1


# ---------------------------------------------------------------------------
# 2. GET /api/requests/leaving-soon
# ---------------------------------------------------------------------------


def test_leaving_soon_maintenance_skips_call_and_reports_maintenance(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    get_mock = AsyncMock(return_value=[{"title": "Old Movie"}])
    monkeypatch.setattr(maintainerr, "get_leaving_soon", get_mock)
    set_service_maintenance("maintainerr", True)

    with caplog.at_level(logging.DEBUG, logger="app.routers.requests"):
        resp = as_viewer.get("/api/requests/leaving-soon")

    assert resp.status_code == 200
    data = resp.json()
    assert data == {
        "configured": True,
        "items": [],
        "degraded": {},
        "maintenance": ["maintainerr"],
    }
    assert get_mock.await_count == 0
    assert _warnings_only(caplog.records) == []


def test_leaving_soon_real_error_populates_degraded_and_empty_maintenance(
    as_viewer: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(
        maintainerr,
        "get_leaving_soon",
        AsyncMock(
            side_effect=IntegrationError(
                "maintainerr",
                "HTTP 502: bad gateway (token=SECRET_MAINT_TOKEN)",
                status_code=502,
            )
        ),
    )

    resp = as_viewer.get("/api/requests/leaving-soon")
    assert resp.status_code == 200
    data = resp.json()
    assert data["configured"] is True
    assert data["items"] == []
    assert data["maintenance"] == []
    assert "maintainerr" in data["degraded"]
    assert "SECRET_MAINT_TOKEN" not in data["degraded"]["maintainerr"]


# ---------------------------------------------------------------------------
# 3. build_availability_index
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_build_availability_index_single_service_maintenance_preserves_healthy_and_skips_cache(
    monkeypatch,
    caplog,
):
    media_requests._availability_index_cache.clear()
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    radarr_mock = AsyncMock(return_value=[{"title": "Dune", "year": 2021, "hasFile": True}])
    sonarr_mock = AsyncMock(
        return_value=[{"title": "Severance", "year": 2022, "statistics": {"episodeFileCount": 9}}]
    )
    monkeypatch.setattr(radarr, "get_library_movies", radarr_mock)
    monkeypatch.setattr(sonarr, "get_library_series", sonarr_mock)

    set_service_maintenance("radarr", True)
    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        index = await media_requests.build_availability_index()

    assert radarr_mock.await_count == 0
    assert sonarr_mock.await_count == 1
    assert index.degraded == {}
    assert index.maintenance == ["radarr"]
    assert index.has("Severance", year=2022, media_type="show") is True
    assert "index" not in media_requests._availability_index_cache
    assert _warnings_only(caplog.records) == []

    # Ending maintenance immediately recovers without stale cache.
    set_service_maintenance("radarr", False)
    recovered = await media_requests.build_availability_index()
    assert radarr_mock.await_count == 1
    assert recovered.maintenance == []
    assert recovered.degraded == {}
    assert recovered.has("Dune", year=2021, media_type="movie") is True
    assert "index" in media_requests._availability_index_cache


@pytest.mark.asyncio
async def test_build_availability_index_all_services_in_maintenance_returns_empty_index(
    monkeypatch,
    caplog,
):
    media_requests._availability_index_cache.clear()
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    radarr_mock = AsyncMock(return_value=[])
    sonarr_mock = AsyncMock(return_value=[])
    monkeypatch.setattr(radarr, "get_library_movies", radarr_mock)
    monkeypatch.setattr(sonarr, "get_library_series", sonarr_mock)

    set_service_maintenance("radarr", True)
    set_service_maintenance("sonarr", True)

    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        index = await media_requests.build_availability_index()

    assert len(index) == 0
    assert index.degraded == {}
    assert set(index.maintenance) == {"radarr", "sonarr"}
    assert radarr_mock.await_count == 0
    assert sonarr_mock.await_count == 0
    assert "index" not in media_requests._availability_index_cache
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_build_availability_index_still_raises_when_all_configured_fail(monkeypatch):
    media_requests._availability_index_cache.clear()
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    monkeypatch.setattr(
        radarr,
        "get_library_movies",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 503", status_code=503)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_library_series",
        AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 502", status_code=502)),
    )

    with pytest.raises(IntegrationError):
        await media_requests.build_availability_index()


# ---------------------------------------------------------------------------
# 4. GET /api/requests/me
# ---------------------------------------------------------------------------


def test_requests_me_single_and_all_arr_maintenance_no_warnings_no_degraded(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
    caplog,
):
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = "p-viewer"
    db.add(viewer)
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune: Part Two",
            media_type="movie",
            backend="pulsarr",
            result="submitted",
        )
    )
    db.commit()

    media_requests._availability_index_cache.clear()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")

    radarr_queue = AsyncMock(return_value=[])
    radarr_tags = AsyncMock(return_value=set())
    radarr_lib = AsyncMock(return_value=[])
    sonarr_queue = AsyncMock(return_value=[])
    sonarr_tags = AsyncMock(return_value=set())
    sonarr_lib = AsyncMock(return_value=[])
    pulsarr_quota = AsyncMock(return_value={"movie": {"used": 1, "limit": 5}})

    monkeypatch.setattr(radarr, "get_queue", radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", radarr_tags)
    monkeypatch.setattr(radarr, "get_library_movies", radarr_lib)
    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", sonarr_tags)
    monkeypatch.setattr(sonarr, "get_library_series", sonarr_lib)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", pulsarr_quota)
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    # Single-service maintenance (Radarr + Pulsarr paused, Sonarr healthy)
    set_service_maintenance("radarr", True)
    set_service_maintenance("pulsarr", True)
    with caplog.at_level(logging.DEBUG):
        resp = as_viewer.get("/api/requests/me")

    assert resp.status_code == 200
    data = resp.json()
    assert data["degraded"] == {}
    assert set(data["maintenance"]) == {"radarr", "pulsarr"}
    assert len(data["requests"]) == 1
    assert radarr_queue.await_count == 0
    assert radarr_tags.await_count == 0
    assert radarr_lib.await_count == 0
    assert pulsarr_quota.await_count == 0
    assert _warnings_only(caplog.records) == []

    # All configured *arr services paused simultaneously
    caplog.clear()
    set_service_maintenance("sonarr", True)
    with caplog.at_level(logging.DEBUG):
        resp_all = as_viewer.get("/api/requests/me")

    assert resp_all.status_code == 200
    data_all = resp_all.json()
    assert data_all["degraded"] == {}
    assert set(data_all["maintenance"]) == {"radarr", "sonarr", "pulsarr"}
    assert len(data_all["requests"]) == 1
    assert _warnings_only(caplog.records) == []


# ---------------------------------------------------------------------------
# 5. GET /api/requests/upcoming & fetch_upcoming_and_recent
# ---------------------------------------------------------------------------


def test_upcoming_maintenance_skips_paused_services_and_preserves_healthy(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    plex_mock = AsyncMock(return_value=[{"title": "Inception"}])
    radarr_mock = AsyncMock(
        return_value=[{"title": "Nosferatu", "year": 2024, "digitalRelease": "2026-12-20T00:00:00Z"}]
    )
    sonarr_mock = AsyncMock(return_value=[])
    monkeypatch.setattr(plex, "get_recently_added", plex_mock)
    monkeypatch.setattr(radarr, "get_calendar", radarr_mock)
    monkeypatch.setattr(sonarr, "get_calendar", sonarr_mock)

    set_service_maintenance("plex", True)
    set_service_maintenance("sonarr", True)

    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        resp = as_viewer.get("/api/requests/upcoming")

    assert resp.status_code == 200
    data = resp.json()
    assert data["degraded"] == {}
    assert set(data["maintenance"]) == {"plex", "sonarr"}
    assert data["recently_added"] == []
    assert len(data["movies_upcoming"]) == 1
    assert plex_mock.await_count == 0
    assert sonarr_mock.await_count == 0
    assert radarr_mock.await_count == 1
    assert _warnings_only(caplog.records) == []


# ---------------------------------------------------------------------------
# 6. Subtitles: find_library_titles_with_status, POST /api/subtitles/search,
#    GET /api/subtitles/recent
# ---------------------------------------------------------------------------


def test_subtitles_search_reports_maintenance_and_degraded(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    radarr_mock = AsyncMock(return_value=[])
    sonarr_mock = AsyncMock(
        side_effect=IntegrationError(
            "sonarr",
            "HTTP 503: down (apikey=SONARR_SECRET_KEY)",
            status_code=503,
        )
    )
    monkeypatch.setattr(radarr, "get_library_movies", radarr_mock)
    monkeypatch.setattr(sonarr, "get_library_series", sonarr_mock)

    set_service_maintenance("radarr", True)
    with caplog.at_level(logging.DEBUG, logger="app.subtitles"):
        resp = as_viewer.post("/api/subtitles/search", json={"query": "Dune"})

    assert resp.status_code == 200
    data = resp.json()
    assert data["candidates"] == []
    assert data["maintenance"] == ["radarr"]
    assert "sonarr" in data["degraded"]
    assert "radarr" not in data["degraded"]
    assert "SONARR_SECRET_KEY" not in data["degraded"]["sonarr"]
    assert radarr_mock.await_count == 0


def test_subtitles_recent_tautulli_maintenance_and_failure(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    history_mock = AsyncMock(return_value=[])
    monkeypatch.setattr(tautulli, "get_user_history", history_mock)

    # Maintenance case
    set_service_maintenance("tautulli", True)
    with caplog.at_level(logging.DEBUG, logger="app.routers.subtitles"):
        resp_maint = as_viewer.get("/api/subtitles/recent")

    assert resp_maint.status_code == 200
    assert resp_maint.json() == {
        "items": [],
        "degraded": {},
        "maintenance": ["tautulli"],
    }
    assert history_mock.await_count == 0
    assert _warnings_only(caplog.records) == []

    # Real outage case
    set_service_maintenance("tautulli", False)
    monkeypatch.setattr(
        tautulli,
        "get_user_history",
        AsyncMock(
            side_effect=IntegrationError(
                "tautulli",
                "HTTP 502: timeout (apikey=TAUTULLI_SECRET_99)",
                status_code=502,
            )
        ),
    )
    resp_err = as_viewer.get("/api/subtitles/recent")
    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["items"] == []
    assert body_err["maintenance"] == []
    assert "tautulli" in body_err["degraded"]
    assert "TAUTULLI_SECRET_99" not in body_err["degraded"]["tautulli"]


def test_subtitles_recent_propagates_arr_maintenance_and_failure(
    as_viewer: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    monkeypatch.setattr(
        tautulli,
        "get_user_history",
        AsyncMock(
            return_value=[
                {"media_type": "movie", "title": "Dune", "year": 2021},
                {"media_type": "episode", "grandparent_title": "Severance", "year": 2022},
            ]
        ),
    )
    monkeypatch.setattr(
        sonarr,
        "get_library_series",
        AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 503: down", status_code=503)),
    )
    set_service_maintenance("radarr", True)

    resp = as_viewer.get("/api/subtitles/recent")
    assert resp.status_code == 200
    body = resp.json()
    assert body["items"] == []
    assert body["maintenance"] == ["radarr"]
    assert "sonarr" in body["degraded"]
    assert "radarr" not in body["degraded"]


@pytest.mark.asyncio
async def test_find_library_titles_wrapper_preserves_list_return(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    set_service_maintenance("radarr", True)

    items = await subtitles.find_library_titles("Dune", media_type="movie")
    assert items == []


# ---------------------------------------------------------------------------
# 7. GET /api/status/playback-checkup
# ---------------------------------------------------------------------------


def test_playback_checkup_maintenance_and_degraded(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    status_router._compute_playback_checkup.cache_clear()
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    history_mock = AsyncMock(return_value=[])
    monkeypatch.setattr(tautulli, "get_user_history", history_mock)

    # Maintenance case
    set_service_maintenance("tautulli", True)
    with caplog.at_level(logging.DEBUG, logger="app.routers.status"):
        resp_maint = as_viewer.get("/api/status/playback-checkup")

    assert resp_maint.status_code == 200
    assert resp_maint.json() == {
        "issue": None,
        "degraded": {},
        "maintenance": ["tautulli"],
    }
    assert history_mock.await_count == 0
    assert _warnings_only(caplog.records) == []

    # Real IntegrationError case
    set_service_maintenance("tautulli", False)
    status_router._compute_playback_checkup.cache_clear()
    monkeypatch.setattr(
        tautulli,
        "get_user_history",
        AsyncMock(
            side_effect=IntegrationError(
                "tautulli",
                "HTTP 503: down (apikey=CHECKUP_SECRET_42)",
                status_code=503,
            )
        ),
    )

    resp_err = as_viewer.get("/api/status/playback-checkup")
    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["issue"] is None
    assert body_err["maintenance"] == []
    assert "tautulli" in body_err["degraded"]
    assert "CHECKUP_SECRET_42" not in body_err["degraded"]["tautulli"]


def test_playback_checkup_propagates_stream_data_failures_without_caching(
    as_viewer: TestClient,
    monkeypatch,
    caplog,
):
    status_router._compute_playback_checkup.cache_clear()
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    transcode_rows = [
        {
            "row_id": 501,
            "title": "Dune",
            "player": "Samsung TV",
            "platform": "Tizen",
            "transcode_decision": "transcode",
        },
        {
            "row_id": 502,
            "title": "Arrival",
            "player": "Samsung TV",
            "platform": "Tizen",
            "transcode_decision": "transcode",
        },
    ]

    async def fake_history(tautulli_user_id, length=10, *, grouping=None):
        return transcode_rows

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)

    # 1. IntegrationError from get_stream_data -> degraded["tautulli"], not cached.
    async def fail_stream_integration(row_id):
        raise IntegrationError(
            "tautulli",
            "HTTP 503: stream lookup failed (apikey=STREAM_SECRET_77)",
            status_code=503,
        )

    monkeypatch.setattr(tautulli, "get_stream_data", fail_stream_integration)
    resp_err = as_viewer.get("/api/status/playback-checkup")
    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["issue"] is None
    assert body_err["maintenance"] == []
    assert "tautulli" in body_err["degraded"]
    assert "STREAM_SECRET_77" not in body_err["degraded"]["tautulli"]
    assert status_router._compute_playback_checkup.cache_has("1001") is False

    # 2. CircuitBreakerOpenError from get_stream_data -> degraded["tautulli"], no warnings, not cached.
    async def fail_stream_breaker(row_id):
        raise CircuitBreakerOpenError("tautulli", retry_after=30)

    monkeypatch.setattr(tautulli, "get_stream_data", fail_stream_breaker)
    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.routers.status"):
        resp_cb = as_viewer.get("/api/status/playback-checkup")
    assert resp_cb.status_code == 200
    body_cb = resp_cb.json()
    assert body_cb["issue"] is None
    assert body_cb["maintenance"] == []
    assert "tautulli" in body_cb["degraded"]
    assert _warnings_only(caplog.records) == []
    assert status_router._compute_playback_checkup.cache_has("1001") is False

    # 3. ServiceMaintenanceError from get_stream_data -> maintenance: ["tautulli"], no warnings, not cached.
    async def fail_stream_maint(row_id):
        raise ServiceMaintenanceError("tautulli")

    monkeypatch.setattr(tautulli, "get_stream_data", fail_stream_maint)
    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.routers.status"):
        resp_maint = as_viewer.get("/api/status/playback-checkup")
    assert resp_maint.status_code == 200
    assert resp_maint.json() == {
        "issue": None,
        "degraded": {},
        "maintenance": ["tautulli"],
    }
    assert _warnings_only(caplog.records) == []
    assert status_router._compute_playback_checkup.cache_has("1001") is False

    # 4. Once Tautulli recovers, the next call succeeds immediately and caches the diagnosis.
    async def ok_stream_data(row_id):
        return {
            "video_full_resolution": "1080p",
            "stream_video_full_resolution": "720p",
            "stream_subtitle_decision": "copy",
        }

    monkeypatch.setattr(tautulli, "get_stream_data", ok_stream_data)
    resp_ok = as_viewer.get("/api/status/playback-checkup")
    assert resp_ok.status_code == 200
    body_ok = resp_ok.json()
    assert body_ok["degraded"] == {}
    assert body_ok["maintenance"] == []
    assert body_ok["issue"]["kind"] == "quality_downscale"
    assert status_router._compute_playback_checkup.cache_has("1001") is True
