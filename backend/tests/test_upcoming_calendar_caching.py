"""Regression tests for TTL caching on PlexClient.get_recently_added and ArrClient.get_calendar."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import media_requests
from app.agent import handlers
from app.agent.handlers import ToolContext
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError, ServiceMaintenanceError
from app.integrations.plex import plex
from app.models import User


def _configure_clients(monkeypatch) -> None:
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")


def _plex_payload(title: str = "Dune: Part Two") -> dict:
    return {
        "MediaContainer": {
            "Metadata": [
                {
                    "ratingKey": "101",
                    "type": "movie",
                    "title": title,
                    "year": 2024,
                    "addedAt": 1730000000,
                }
            ]
        }
    }


def _radarr_payload(title: str = "Nosferatu") -> list[dict]:
    return [
        {
            "title": title,
            "year": 2024,
            "tmdbId": 426063,
            "digitalRelease": "2026-12-25T00:00:00Z",
            "hasFile": False,
            "monitored": True,
        }
    ]


def _sonarr_payload(title: str = "Severance") -> list[dict]:
    return [
        {
            "series": {"title": title, "year": 2022, "tvdbId": 371980},
            "title": "Hello, Ms. Cobel",
            "seasonNumber": 2,
            "episodeNumber": 1,
            "airDateUtc": "2026-12-24T00:00:00Z",
            "hasFile": False,
            "monitored": True,
        }
    ]


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_caches_repeated_calls_per_service(monkeypatch):
    _configure_clients(monkeypatch)

    plex_get = AsyncMock(return_value=_plex_payload())
    radarr_get = AsyncMock(return_value=_radarr_payload())
    sonarr_get = AsyncMock(return_value=_sonarr_payload())

    monkeypatch.setattr(plex, "get", plex_get)
    monkeypatch.setattr(radarr, "get", radarr_get)
    monkeypatch.setattr(sonarr, "get", sonarr_get)

    first = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)
    second = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)

    assert first == second
    assert first["recently_added"][0]["title"] == "Dune: Part Two"
    assert [e["title"] for e in first["upcoming"]] == ["Severance", "Nosferatu"]
    assert first["degraded"] == {}
    assert first["maintenance"] == []

    assert plex_get.await_count == 1
    assert radarr_get.await_count == 1
    assert sonarr_get.await_count == 1


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_coalesces_concurrent_bursts(monkeypatch):
    _configure_clients(monkeypatch)

    gate = asyncio.Event()
    started = {"plex": 0, "radarr": 0, "sonarr": 0}

    async def slow_plex_get(*args, **kwargs):
        started["plex"] += 1
        await gate.wait()
        return _plex_payload()

    async def slow_radarr_get(*args, **kwargs):
        started["radarr"] += 1
        await gate.wait()
        return _radarr_payload()

    async def slow_sonarr_get(*args, **kwargs):
        started["sonarr"] += 1
        await gate.wait()
        return _sonarr_payload()

    monkeypatch.setattr(plex, "get", slow_plex_get)
    monkeypatch.setattr(radarr, "get", slow_radarr_get)
    monkeypatch.setattr(sonarr, "get", slow_sonarr_get)

    tasks = [
        asyncio.create_task(media_requests.fetch_upcoming_and_recent(days=14, limit=12))
        for _ in range(6)
    ]
    await asyncio.sleep(0.02)
    gate.set()
    results = await asyncio.gather(*tasks)

    assert len(results) == 6
    assert all(r == results[0] for r in results)
    assert started == {"plex": 1, "radarr": 1, "sonarr": 1}


@pytest.mark.asyncio
async def test_rest_endpoint_and_chat_tool_share_client_caches(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch,
):
    _configure_clients(monkeypatch)

    plex_get = AsyncMock(return_value=_plex_payload())
    radarr_get = AsyncMock(return_value=_radarr_payload())
    sonarr_get = AsyncMock(return_value=_sonarr_payload())

    monkeypatch.setattr(plex, "get", plex_get)
    monkeypatch.setattr(radarr, "get", radarr_get)
    monkeypatch.setattr(sonarr, "get", sonarr_get)

    # First call via REST endpoint with default days=14, limit=12.
    resp = as_viewer.get("/api/requests/upcoming")
    assert resp.status_code == 200
    rest_data = resp.json()
    assert rest_data["recently_added"][0]["title"] == "Dune: Part Two"
    assert [u["title"] for u in rest_data["upcoming"]] == ["Severance", "Nosferatu"]
    assert plex_get.await_count == 1
    assert radarr_get.await_count == 1
    assert sonarr_get.await_count == 1

    # Second call via chat agent tool (uses days=14, limit=12) reuses all 3 caches.
    ctx = ToolContext(user=viewer, session=db)
    chat_data = await handlers.get_whats_new_and_upcoming(ctx, kind="both")
    assert chat_data["recently_added_count"] == 1
    assert chat_data["recently_added"][0]["title"] == "Dune: Part Two"
    assert chat_data["upcoming_count"] == 2
    assert [u["title"] for u in chat_data["upcoming"]] == ["Severance", "Nosferatu"]

    assert plex_get.await_count == 1
    assert radarr_get.await_count == 1
    assert sonarr_get.await_count == 1


@pytest.mark.asyncio
async def test_parameter_normalization_and_client_isolation(monkeypatch):
    _configure_clients(monkeypatch)

    plex_get = AsyncMock(return_value=_plex_payload())
    radarr_get = AsyncMock(return_value=_radarr_payload("Movie A"))
    sonarr_get = AsyncMock(return_value=_sonarr_payload("Show B"))

    monkeypatch.setattr(plex, "get", plex_get)
    monkeypatch.setattr(radarr, "get", radarr_get)
    monkeypatch.setattr(sonarr, "get", sonarr_get)

    # Clamped upper bounds map to the same normalized cache key.
    await media_requests.fetch_upcoming_and_recent(days=60, limit=50)
    await media_requests.fetch_upcoming_and_recent(days=999, limit=999)
    assert plex_get.await_count == 1
    assert radarr_get.await_count == 1
    assert sonarr_get.await_count == 1

    # Clamped lower bounds map to the same normalized cache key (distinct from 60/50).
    await media_requests.fetch_upcoming_and_recent(days=1, limit=1)
    await media_requests.fetch_upcoming_and_recent(days=-5, limit=0)
    assert plex_get.await_count == 2
    assert radarr_get.await_count == 2
    assert sonarr_get.await_count == 2

    # Radarr and Sonarr stay isolated even when called with identical days=14.
    radarr_items = await radarr.get_calendar(days=14)
    sonarr_items = await sonarr.get_calendar(days=14)
    assert radarr_items[0]["title"] == "Movie A"
    assert sonarr_items[0]["series"]["title"] == "Show B"
    assert radarr_get.await_count == 3
    assert sonarr_get.await_count == 3


@pytest.mark.asyncio
async def test_errors_and_maintenance_not_cached_while_healthy_siblings_stay_cached(monkeypatch):
    _configure_clients(monkeypatch)

    plex_get = AsyncMock(return_value=_plex_payload())
    radarr_get = AsyncMock(
        side_effect=[
            IntegrationError("radarr", "HTTP 504: timeout", status_code=504),
            _radarr_payload("Recovered Movie"),
        ]
    )
    sonarr_get = AsyncMock(
        side_effect=[
            ServiceMaintenanceError("sonarr"),
            _sonarr_payload("Unpaused Show"),
        ]
    )

    monkeypatch.setattr(plex, "get", plex_get)
    monkeypatch.setattr(radarr, "get", radarr_get)
    monkeypatch.setattr(sonarr, "get", sonarr_get)

    first = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)
    assert len(first["recently_added"]) == 1
    assert first["movies_upcoming"] == []
    assert first["shows_upcoming"] == []
    assert "radarr" in first["degraded"]
    assert "sonarr" in first["maintenance"]
    assert "plex" not in first["degraded"]

    # Next call: Plex serves from cache, while Radarr and Sonarr retry and recover.
    second = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)
    assert len(second["recently_added"]) == 1
    assert second["movies_upcoming"][0]["title"] == "Recovered Movie"
    assert second["shows_upcoming"][0]["title"] == "Unpaused Show"
    assert second["degraded"] == {}
    assert second["maintenance"] == []

    assert plex_get.await_count == 1
    assert radarr_get.await_count == 2
    assert sonarr_get.await_count == 2


@pytest.mark.asyncio
async def test_admin_maintenance_toggle_clears_plex_and_arr_caches(
    as_owner: TestClient,
    monkeypatch,
):
    _configure_clients(monkeypatch)

    plex_responses = iter([_plex_payload("Before"), _plex_payload("After")])
    radarr_responses = iter([_radarr_payload("Before Movie"), _radarr_payload("After Movie")])
    sonarr_responses = iter([_sonarr_payload("Before Show"), _sonarr_payload("After Show")])
    counts = {"plex": 0, "radarr": 0, "sonarr": 0}

    async def fake_plex_get(*args, **kwargs):
        counts["plex"] += 1
        return next(plex_responses)

    async def fake_radarr_get(*args, **kwargs):
        counts["radarr"] += 1
        return next(radarr_responses)

    async def fake_sonarr_get(*args, **kwargs):
        counts["sonarr"] += 1
        return next(sonarr_responses)

    monkeypatch.setattr(plex, "get", fake_plex_get)
    monkeypatch.setattr(radarr, "get", fake_radarr_get)
    monkeypatch.setattr(sonarr, "get", fake_sonarr_get)
    monkeypatch.setattr(
        "app.routers.admin.probe_single_integration",
        AsyncMock(return_value={"configured": True, "ok": True}),
    )

    first = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)
    assert first["recently_added"][0]["title"] == "Before"
    assert first["movies_upcoming"][0]["title"] == "Before Movie"
    assert first["shows_upcoming"][0]["title"] == "Before Show"

    # Toggle maintenance on and off for each service; admin.py clears caches via cache_clear().
    for svc in ("plex", "radarr", "sonarr"):
        on_resp = as_owner.patch(f"/api/admin/integrations/{svc}", json={"maintenance": True})
        assert on_resp.status_code == 200
        off_resp = as_owner.patch(f"/api/admin/integrations/{svc}", json={"maintenance": False})
        assert off_resp.status_code == 200

    second = await media_requests.fetch_upcoming_and_recent(days=14, limit=12)
    assert second["recently_added"][0]["title"] == "After"
    assert second["movies_upcoming"][0]["title"] == "After Movie"
    assert second["shows_upcoming"][0]["title"] == "After Show"
    assert counts == {"plex": 2, "radarr": 2, "sonarr": 2}


@pytest.mark.asyncio
async def test_arr_clear_library_caches_invalidates_get_calendar(monkeypatch):
    _configure_clients(monkeypatch)

    radarr_get = AsyncMock(
        side_effect=[_radarr_payload("Initial Movie"), _radarr_payload("Newly Monitored Movie")]
    )
    monkeypatch.setattr(radarr, "get", radarr_get)

    first = await radarr.get_calendar(days=14)
    second = await radarr.get_calendar(days=14)
    assert first[0]["title"] == "Initial Movie"
    assert second[0]["title"] == "Initial Movie"
    assert radarr_get.await_count == 1

    radarr._clear_library_caches()

    third = await radarr.get_calendar(days=14)
    assert third[0]["title"] == "Newly Monitored Movie"
    assert radarr_get.await_count == 2
