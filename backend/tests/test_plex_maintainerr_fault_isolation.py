"""Tests for Plex unavailability propagation and Maintainerr bounded fan-out."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import push, watchdog
from app.agent.handlers import ToolContext, get_media_tracks, prepare_rescue_leaving_soon
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.maintainerr import MaintainerrClient, maintainerr
from app.integrations.plex import PlexClient, plex
from app.models import RequestAudit, User


def _collections_payload(count: int = 3, *, days_ago: int = 28, delete_after: int = 30) -> list[dict[str, Any]]:
    add_dt = (datetime.now(UTC) - timedelta(days=days_ago)).isoformat()
    return [
        {
            "id": 1,
            "title": "Leaving Soon",
            "isActive": True,
            "deleteAfterDays": delete_after,
            "type": 1,
            "media": [
                {
                    "mediaServerId": str(100 + i),
                    "tmdbId": 500 + i,
                    "addDate": add_dt,
                    "image_path": f"/poster{i}.jpg",
                }
                for i in range(count)
            ],
        }
    ]


# ---------------------------------------------------------------------------
# 1. PlexClient.get_metadata and get_media_tracks error propagation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("plex"),
        CircuitBreakerOpenError("plex", 30),
        IntegrationError("plex", "HTTP 503: Service Unavailable", status_code=503),
        IntegrationError("plex", "timed out"),
    ],
)
async def test_plex_metadata_and_tracks_propagate_non_404_errors_without_caching(
    monkeypatch: pytest.MonkeyPatch,
    exc: IntegrationError,
):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "token"
    client.get_metadata.cache_clear()

    calls = 0

    async def fake_get(path: str, **kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        raise exc

    monkeypatch.setattr(client, "get", fake_get)

    with pytest.raises(type(exc)) as meta_err:
        await client.get_metadata("42")
    assert meta_err.value is exc
    assert calls == 1

    # Failure was not cached: a second call invokes upstream again.
    with pytest.raises(type(exc)):
        await client.get_metadata("42")
    assert calls == 2

    with pytest.raises(type(exc)) as tracks_err:
        await client.get_media_tracks("42")
    assert tracks_err.value is exc
    assert calls == 3


@pytest.mark.asyncio
async def test_plex_metadata_and_tracks_return_none_on_404_or_empty_payload(
    monkeypatch: pytest.MonkeyPatch,
):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "token"
    client.get_metadata.cache_clear()

    async def fake_get_404(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)

    monkeypatch.setattr(client, "get", fake_get_404)
    assert await client.get_metadata("404") is None
    assert await client.get_media_tracks("404") is None

    async def fake_get_empty(path: str, **kwargs: Any) -> Any:
        return {"MediaContainer": {"Metadata": []}}

    monkeypatch.setattr(client, "get", fake_get_empty)
    assert await client.get_metadata("empty") is None
    assert await client.get_media_tracks("empty") is None


@pytest.mark.asyncio
async def test_plex_metadata_caches_while_media_tracks_stays_uncached_and_guards_inputs(
    monkeypatch: pytest.MonkeyPatch,
):
    client = PlexClient()
    client.base_url = None
    client.token = None
    client.get_metadata.cache_clear()

    calls = 0

    async def fake_get(path: str, **kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        return {
            "MediaContainer": {
                "Metadata": [
                    {
                        "ratingKey": "77",
                        "title": "Arrival",
                        "year": 2016,
                        "type": "episode",
                        "Media": [],
                    }
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    # Unconfigured client returns None without hitting upstream.
    assert await client.get_metadata("77") is None
    assert await client.get_media_tracks("77") is None
    assert calls == 0

    # Configured client with empty rating_key returns None without hitting upstream.
    client.base_url = "http://plex:32400"
    client.token = "token"
    assert await client.get_metadata("") is None
    assert await client.get_media_tracks("") is None
    assert calls == 0

    # get_metadata caches non-None items and normalizes media_type.
    first_meta = await client.get_metadata("77")
    second_meta = await client.get_metadata("77")
    assert first_meta == second_meta
    assert first_meta is not None
    assert first_meta["media_type"] == "show"
    assert calls == 1

    # get_media_tracks stays uncached and preserves raw item type.
    first_tracks = await client.get_media_tracks("77")
    second_tracks = await client.get_media_tracks("77")
    assert first_tracks is not None
    assert second_tracks is not None
    assert first_tracks["media_type"] == "episode"
    assert calls == 3


# ---------------------------------------------------------------------------
# 2. MaintainerrClient.get_leaving_soon pre-flight guard, abort, and 404 fallback
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_maintainerr_skips_plex_calls_during_maintenance_and_does_not_cache(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    set_service_maintenance("plex", True, session=db)

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    collections_calls = 0

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        nonlocal collections_calls
        collections_calls += 1
        return _collections_payload(3)

    plex_calls = 0

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        nonlocal plex_calls
        plex_calls += 1
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [{"ratingKey": rk, "title": "Dune", "type": "movie"} for rk in keys]
            }
        }

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_get)

    with pytest.raises(ServiceMaintenanceError) as exc_info:
        await client.get_leaving_soon()
    assert exc_info.value.service == "plex"
    assert plex_calls == 0

    # Recovery after maintenance ends must not hit any stale placeholder cache
    # while reusing the cached raw Maintainerr collection response.
    set_service_maintenance("plex", False, session=db)
    items = await client.get_leaving_soon()
    assert collections_calls == 1
    assert plex_calls == 1
    assert all(item["title"] == "Dune" for item in items)


@pytest.mark.asyncio
async def test_maintainerr_skips_plex_calls_when_circuit_breaker_open_and_does_not_cache(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    for _ in range(plex.breaker.threshold):
        plex.breaker.record_failure()
    assert plex.breaker.is_open

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    collections_calls = 0

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        nonlocal collections_calls
        collections_calls += 1
        return _collections_payload(4)

    plex_calls = 0

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        nonlocal plex_calls
        plex_calls += 1
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [{"ratingKey": rk, "title": "Arrival", "type": "movie"} for rk in keys]
            }
        }

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_get)

    with pytest.raises(CircuitBreakerOpenError) as exc_info:
        await client.get_leaving_soon()
    assert exc_info.value.service == "plex"
    assert plex_calls == 0

    plex.breaker.reset()
    items = await client.get_leaving_soon()
    assert collections_calls == 1
    assert plex_calls == 1
    assert all(item["title"] == "Arrival" for item in items)


@pytest.mark.asyncio
async def test_maintainerr_aborts_mid_batch_when_plex_trips_breaker_or_maintenance(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    collections_calls = 0

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        nonlocal collections_calls
        collections_calls += 1
        return _collections_payload(20)

    plex_calls = 0

    async def fake_metadata(rating_key: str) -> dict[str, Any] | None:
        nonlocal plex_calls
        plex_calls += 1
        if plex_calls >= 2:
            raise CircuitBreakerOpenError("plex", 30)
        await asyncio.sleep(0.01)
        return {"title": f"Movie {rating_key}", "year": 2024, "media_type": "movie"}

    async def fake_batch_404(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_batch_404)
    monkeypatch.setattr(plex, "get_metadata", fake_metadata)

    with pytest.raises(CircuitBreakerOpenError) as exc_info:
        await client.get_leaving_soon()
    assert exc_info.value.service == "plex"
    # Remaining pending items beyond initial concurrent wave were skipped.
    assert plex_calls < 20

    # Cache remained empty so a subsequent call after recovery fetches fresh data.
    async def recovered_metadata(rating_key: str) -> dict[str, Any] | None:
        return {"title": f"Recovered {rating_key}", "year": 2025, "media_type": "movie"}

    monkeypatch.setattr(plex, "get_metadata", recovered_metadata)
    items = await client.get_leaving_soon()
    assert collections_calls == 1
    assert len(items) == 20
    assert items[0]["title"].startswith("Recovered ")


@pytest.mark.asyncio
async def test_maintainerr_fault_isolated_reuses_plex_cache_and_falls_back_during_breaker_open(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    plex.get_metadata.cache_clear()
    plex.get_metadata.cache_set(
        {"rating_key": "100", "title": "Cached Dune", "year": 2021, "media_type": "movie"},
        plex,
        "100",
    )
    for _ in range(plex.breaker.threshold):
        plex.breaker.record_failure()
    assert plex.breaker.is_open

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    collections_calls = 0

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        nonlocal collections_calls
        collections_calls += 1
        return _collections_payload(3)

    plex_calls = 0

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        nonlocal plex_calls
        plex_calls += 1
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Live {rk}", "year": 2024, "type": "movie"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_get)

    res = await client.get_leaving_soon_with_status()
    assert plex_calls == 0
    assert res.plex_status == "degraded"
    assert res.enriched is False
    assert len(res.items) == 3

    by_id = {item["media_server_id"]: item for item in res.items}
    assert by_id["100"]["title"] == "Cached Dune"
    assert by_id["100"]["year"] == 2021
    assert by_id["101"]["title"] == "Plex #101"
    assert by_id["101"]["year"] is None
    assert by_id["101"]["poster"] == "https://image.tmdb.org/t/p/w342/poster1.jpg"
    assert by_id["102"]["title"] == "Plex #102"

    # Once Plex recovers, the next call immediately returns live titles without stale placeholders.
    plex.breaker.reset()
    recovered = await client.get_leaving_soon_with_status()
    assert collections_calls == 1
    assert plex_calls == 1
    assert recovered.plex_status == "ok"
    assert recovered.enriched is True
    rec_by_id = {item["media_server_id"]: item for item in recovered.items}
    assert rec_by_id["100"]["title"] == "Cached Dune"
    assert rec_by_id["101"]["title"] == "Live 101"
    assert rec_by_id["102"]["title"] == "Live 102"


@pytest.mark.asyncio
async def test_maintainerr_fault_isolated_aborts_mid_batch_and_returns_items(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    plex.get_metadata.cache_clear()

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        return _collections_payload(20)

    plex_calls = 0

    async def fake_metadata(rating_key: str) -> dict[str, Any] | None:
        nonlocal plex_calls
        plex_calls += 1
        if plex_calls >= 2:
            raise CircuitBreakerOpenError("plex", 30)
        await asyncio.sleep(0.01)
        return {"title": f"Movie {rating_key}", "year": 2024, "media_type": "movie"}

    async def fake_batch_404(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_batch_404)
    monkeypatch.setattr(plex, "get_metadata", fake_metadata)

    res = await client.get_leaving_soon_with_status()
    assert res.plex_status == "degraded"
    assert res.enriched is False
    assert len(res.items) == 20
    assert 1 <= plex_calls < 20


@pytest.mark.asyncio
async def test_maintainerr_preserves_per_item_404_fallback_when_plex_healthy(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        return _collections_payload(3)

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        keys = path.rsplit("/", 1)[-1].split(",")
        if "101" in keys:
            raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Title {rk}", "year": 2023, "type": "movie"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_get)

    items = await client.get_leaving_soon()
    by_id = {item["media_server_id"]: item for item in items}
    assert by_id["100"]["title"] == "Title 100"
    assert by_id["101"]["title"] == "Plex #101"
    assert by_id["101"]["year"] is None
    assert by_id["102"]["title"] == "Title 102"


# ---------------------------------------------------------------------------
# 3. GET /leaving-soon and POST /leaving-soon/rescue router behavior
# ---------------------------------------------------------------------------


def test_get_leaving_soon_reports_plex_maintenance_and_degraded(
    as_viewer: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    maintainerr.get_leaving_soon.cache_clear()
    plex.get_metadata.cache_clear()

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        return _collections_payload(2)

    plex_calls = 0

    async def fake_plex_ok(path: str, **kwargs: Any) -> Any:
        nonlocal plex_calls
        plex_calls += 1
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Title {rk}", "year": 2023, "type": "movie"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(maintainerr, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_ok)

    # Plex in maintenance -> returns Maintainerr items with fallback titles + maintenance: ["plex"].
    set_service_maintenance("plex", True, session=db)
    resp_maint = as_viewer.get("/api/requests/leaving-soon")
    assert resp_maint.status_code == 200
    body_maint = resp_maint.json()
    assert body_maint["configured"] is True
    assert len(body_maint["items"]) == 2
    assert {it["title"] for it in body_maint["items"]} == {"Plex #100", "Plex #101"}
    assert all(it["poster"] is not None for it in body_maint["items"])
    assert all(it["days_left"] == 2 for it in body_maint["items"])
    assert body_maint["maintenance"] == ["plex"]
    assert body_maint["degraded"] == {}
    assert plex_calls == 0

    # Plex open circuit breaker -> returns Maintainerr items + degraded["plex"] with zero Plex calls.
    set_service_maintenance("plex", False, session=db)
    for _ in range(plex.breaker.threshold):
        plex.breaker.record_failure()
    resp_cb = as_viewer.get("/api/requests/leaving-soon")
    assert resp_cb.status_code == 200
    body_cb = resp_cb.json()
    assert body_cb["configured"] is True
    assert len(body_cb["items"]) == 2
    assert body_cb["maintenance"] == []
    assert "plex" in body_cb["degraded"]
    assert plex_calls == 0
    plex.breaker.reset()

    # Plex outage (5xx) -> returns Maintainerr items + degraded: {"plex": ...}.
    async def fake_plex_503(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 503: Service Unavailable", status_code=503)

    monkeypatch.setattr(plex, "get", fake_plex_503)
    resp_deg = as_viewer.get("/api/requests/leaving-soon")
    assert resp_deg.status_code == 200
    body_deg = resp_deg.json()
    assert body_deg["configured"] is True
    assert len(body_deg["items"]) == 2
    assert {it["title"] for it in body_deg["items"]} == {"Plex #100", "Plex #101"}
    assert body_deg["maintenance"] == []
    assert "plex" in body_deg["degraded"]

    # Plex recovery -> immediately returns real Plex titles without stale placeholder caching.
    monkeypatch.setattr(plex, "get", fake_plex_ok)
    resp_ok = as_viewer.get("/api/requests/leaving-soon")
    assert resp_ok.status_code == 200
    body_ok = resp_ok.json()
    assert body_ok["configured"] is True
    assert body_ok["maintenance"] == []
    assert body_ok["degraded"] == {}
    assert {it["title"] for it in body_ok["items"]} == {"Title 100", "Title 101"}
    assert plex_calls == 1

    # Maintainerr itself in maintenance -> returns items: [] and maintenance: ["maintainerr"].
    set_service_maintenance("maintainerr", True, session=db)
    resp_maint_self = as_viewer.get("/api/requests/leaving-soon")
    assert resp_maint_self.status_code == 200
    body_maint_self = resp_maint_self.json()
    assert body_maint_self["items"] == []
    assert body_maint_self["maintenance"] == ["maintainerr"]
    assert body_maint_self["degraded"] == {}
    set_service_maintenance("maintainerr", False, session=db)

    # Maintainerr itself returning 502 -> returns items: [] and degraded: {"maintainerr": ...}.
    maintainerr.get_leaving_soon.cache_clear()

    async def fake_maint_502(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("maintainerr", "HTTP 502: Bad Gateway", status_code=502)

    monkeypatch.setattr(maintainerr, "get", fake_maint_502)
    resp_maint_err = as_viewer.get("/api/requests/leaving-soon")
    assert resp_maint_err.status_code == 200
    body_maint_err = resp_maint_err.json()
    assert body_maint_err["items"] == []
    assert body_maint_err["maintenance"] == []
    assert "maintainerr" in body_maint_err["degraded"]


def test_post_leaving_soon_rescue_succeeds_when_plex_metadata_fails(
    as_viewer: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")

    async def fake_rescue(media_server_id: str, collection_id: int) -> dict[str, Any]:
        return {"ok": True, "media_server_id": media_server_id, "collection_id": collection_id}

    async def fake_plex_down(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "timed out")

    monkeypatch.setattr(maintainerr, "rescue_item", fake_rescue)
    monkeypatch.setattr(plex, "get", fake_plex_down)

    resp = as_viewer.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "100", "collection_id": 1, "title": "Dune"},
    )
    assert resp.status_code == 200
    assert resp.json()["ok"] is True


# ---------------------------------------------------------------------------
# 4. Watchdog preserves notified_user_leaving during Plex outage/maintenance
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_watchdog_preserves_notified_user_leaving_during_plex_outage_and_maintenance(
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")

    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune",
            media_type="movie",
            result="requested",
            created_at=datetime.now(UTC) - timedelta(days=1),
        )
    )
    db.commit()

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        return _collections_payload(1, days_ago=28, delete_after=30)

    async def fake_plex_ok(path: str, **kwargs: Any) -> Any:
        return {
            "MediaContainer": {
                "Metadata": [{"ratingKey": "100", "title": "Dune", "year": 2021, "type": "movie"}]
            }
        }

    notified: list[tuple[int, str]] = []

    async def fake_notify(user_id: int, title: str, days: int) -> int:
        notified.append((user_id, title))
        return 1

    monkeypatch.setattr(maintainerr, "get", fake_collections)
    monkeypatch.setattr(plex, "get", fake_plex_ok)
    monkeypatch.setattr(push, "notify_user_leaving_soon", fake_notify)

    state = watchdog.WatchdogState()
    assert await watchdog._check_leaving_soon_notifications(state) == 1
    assert state.notified_user_leaving == {f"{viewer.id}:100"}
    assert len(notified) == 1

    # Clear TTL cache and put Plex into maintenance.
    maintainerr.get_leaving_soon.cache_clear()
    set_service_maintenance("plex", True, session=db)
    assert await watchdog._check_leaving_soon_notifications(state) == 0
    assert state.notified_user_leaving == {f"{viewer.id}:100"}

    # Switch to Plex outage (503).
    set_service_maintenance("plex", False, session=db)

    async def fake_plex_down(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 503: Service Unavailable", status_code=503)

    monkeypatch.setattr(plex, "get", fake_plex_down)
    assert await watchdog._check_leaving_soon_notifications(state) == 0
    assert state.notified_user_leaving == {f"{viewer.id}:100"}

    # Recover Plex -> no duplicate notification sent.
    monkeypatch.setattr(plex, "get", fake_plex_ok)
    assert await watchdog._check_leaving_soon_notifications(state) == 0
    assert state.notified_user_leaving == {f"{viewer.id}:100"}
    assert len(notified) == 1


# ---------------------------------------------------------------------------
# 5. Assistant handlers: get_media_tracks & prepare_rescue_leaving_soon
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_handler_get_media_tracks_propagates_maintenance_and_reports_integration_error(
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    ctx = ToolContext(user=viewer, session=db)

    async def fake_search(q: str, limit: int = 8) -> list[dict[str, Any]]:
        return [{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-dune"}]

    monkeypatch.setattr(plex, "search", fake_search)

    async def fake_tracks_maintenance(rk: str) -> dict[str, Any] | None:
        raise ServiceMaintenanceError("plex")

    monkeypatch.setattr(plex, "get_media_tracks", fake_tracks_maintenance)
    with pytest.raises(ServiceMaintenanceError):
        await get_media_tracks(ctx, "Dune")

    async def fake_tracks_down(rk: str) -> dict[str, Any] | None:
        raise IntegrationError("plex", "timed out")

    monkeypatch.setattr(plex, "get_media_tracks", fake_tracks_down)
    res = await get_media_tracks(ctx, "Dune")
    assert "error" in res
    assert "found" not in res


@pytest.mark.asyncio
async def test_handler_prepare_rescue_leaving_soon_reports_plex_unavailability(
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "token")
    ctx = ToolContext(user=viewer, session=db)

    async def fake_collections(path: str, **kwargs: Any) -> Any:
        return _collections_payload(2)

    monkeypatch.setattr(maintainerr, "get", fake_collections)

    # Plex in maintenance -> ServiceMaintenanceError propagates to _dispatch.
    set_service_maintenance("plex", True, session=db)
    with pytest.raises(ServiceMaintenanceError):
        await prepare_rescue_leaving_soon(ctx, "Dune")

    # Plex outage -> returns unavailability error instead of "not currently scheduled for deletion".
    set_service_maintenance("plex", False, session=db)

    async def fake_plex_down(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 502: Bad Gateway", status_code=502)

    monkeypatch.setattr(plex, "get", fake_plex_down)
    res = await prepare_rescue_leaving_soon(ctx, "Dune")
    assert "error" in res
    assert "not currently scheduled for deletion" not in res["error"]
