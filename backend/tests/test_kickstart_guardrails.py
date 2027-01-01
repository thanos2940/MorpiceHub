"""Tests for kickstart guardrails, honest monitored status, partial-show completion,
Pulsarr audit preservation, and queue cache invalidation."""

from __future__ import annotations

import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.integrations.arr import radarr, sonarr
from app.integrations.pulsarr import pulsarr
from app.models import RequestAudit, User
from app.security import COOKIE_NAME, issue_session


@pytest.fixture(autouse=True)
def _hermetic_pulsarr_and_caches(monkeypatch):
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for client in (radarr, sonarr):
        client._clear_library_caches()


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
# Requirement 7: Honest monitored status & diagnostic warning on PUT failure
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_radarr_put_failure_reports_monitored_false_and_warning(
    client: TestClient, viewer: User, db: Session, mock_radarr
):
    """When Radarr PUT fails while promoting an unmonitored movie, return monitored=False and warning."""
    audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Arrival",
        external_id="rk-arrival",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Arrival", "year": 2016, "tmdbId": 329865}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{
            "id": 41,
            "title": "Arrival",
            "year": 2016,
            "tmdbId": 329865,
            "monitored": False,
            "hasFile": False,
            "tags": [],
        }]
    )
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
    respx.put("http://radarr.test:7878/api/v3/movie/41").respond(
        status_code=500, json={"message": "Radarr DB locked"}
    )
    respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 100, "name": "MoviesSearch"}
    )

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    resp = client.post(
        "/api/requests/auto-search",
        json={
            "title": "Arrival",
            "media_type": "movie",
            "year": 2016,
            "request_id": audit.id,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["monitored"] is False
    assert data.get("warning_code") == "monitored_state_update_failed"
    assert "warning" not in data
    assert "diagnostic" not in data
    assert "Radarr DB locked" not in data["message"]


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_series_put_failure_reports_monitored_false(
    client: TestClient, viewer: User, db: Session, mock_sonarr
):
    """When Sonarr series PUT fails, POST /api/requests/auto-search returns monitored=False and warning."""
    audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Dark",
        external_id="rk-dark",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Dark", "year": 2017, "tvdbId": 334824}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{
            "id": 72,
            "title": "Dark",
            "year": 2017,
            "tvdbId": 334824,
            "monitored": False,
            "seasons": [{"seasonNumber": 1, "monitored": False, "statistics": {"episodeFileCount": 0, "episodeCount": 10}}],
            "statistics": {"episodeFileCount": 0, "episodeCount": 26},
            "tags": [],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    respx.put("http://sonarr.test:8989/api/v3/series/72").respond(
        status_code=500, json={"message": "Sonarr write failure"}
    )
    respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 200, "name": "SeriesSearch"}
    )

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    resp = client.post(
        "/api/requests/auto-search",
        json={
            "title": "Dark",
            "media_type": "show",
            "year": 2017,
            "request_id": audit.id,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["monitored"] is False
    assert data.get("warning_code") == "monitored_state_update_failed"
    assert "warning" not in data
    assert "diagnostic" not in data
    assert "Sonarr write failure" not in data["message"]


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_episode_put_failure_reports_monitored_false(mock_sonarr):
    """When Sonarr episode PUT fails, add_or_search_series returns monitored=False and warning."""
    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Fallout", "tvdbId": 385552}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{
            "id": 88,
            "title": "Fallout",
            "tvdbId": 385552,
            "monitored": True,
            "seasons": [{"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 3, "episodeCount": 8}}],
            "statistics": {"episodeFileCount": 3, "episodeCount": 8},
            "tags": [],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    respx.get("http://sonarr.test:8989/api/v3/episode").respond(
        json=[{"id": 1004, "seasonNumber": 1, "episodeNumber": 4, "monitored": False, "hasFile": False}]
    )
    respx.put("http://sonarr.test:8989/api/v3/episode/1004").respond(
        status_code=500, json={"message": "Episode update rejected"}
    )
    respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 999, "name": "EpisodeSearch"}
    )

    res = await mock_sonarr.add_or_search_series(
        term="Fallout", season=1, episode=4, search_now=True
    )
    assert res["monitored"] is False
    assert res["is_complete"] is False
    assert res.get("warning")


# ---------------------------------------------------------------------------
# Requirement 8 & 9: Preserve Pulsarr audit backend/rating_key & partial shows
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_partial_show_does_not_mark_completed_and_preserves_pulsarr_audit(
    client: TestClient, viewer: User, db: Session, mock_sonarr
):
    """Auto-search on a partial TV show must keep audit.result='submitted' and preserve pulsarr backend + rating_key."""
    audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Silo",
        external_id="rk-silo-999",
        backend="pulsarr",
        result="submitted",
        detail='{"year": 2023, "thumb": "https://img.example/silo.jpg"}',
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Silo", "year": 2023, "tvdbId": 403245}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{
            "id": 91,
            "title": "Silo",
            "year": 2023,
            "tvdbId": 403245,
            "monitored": True,
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 3, "episodeCount": 10}},
            ],
            "statistics": {"episodeFileCount": 3, "episodeCount": 10},
            "tags": [],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 301, "name": "SeriesSearch"}
    )

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    resp = client.post(
        "/api/requests/auto-search",
        json={
            "title": "Silo",
            "media_type": "show",
            "year": 2023,
            "rating_key": "rk-silo-999",
            "request_id": audit.id,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["monitored"] is True

    db.refresh(audit)
    assert audit.result == "submitted"  # Partial show (3/10) must NOT be marked completed
    assert audit.backend == "pulsarr"   # Must preserve pulsarr backend
    assert audit.external_id == "rk-silo-999"  # Must preserve Plex rating_key


@pytest.mark.asyncio
@respx.mock
async def test_complete_show_marks_audit_completed(
    client: TestClient, viewer: User, db: Session, mock_sonarr
):
    """When all episodes of a show are present, auto-search marks audit.result='completed'."""
    audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Chernobyl",
        external_id="rk-chernobyl",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[{"title": "Chernobyl", "year": 2019, "tvdbId": 360893}]
    )
    respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[{
            "id": 92,
            "title": "Chernobyl",
            "year": 2019,
            "tvdbId": 360893,
            "monitored": True,
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 5, "episodeCount": 5}},
            ],
            "statistics": {"episodeFileCount": 5, "episodeCount": 5},
            "tags": [],
        }]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(json=[])
    respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 302, "name": "SeriesSearch"}
    )

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    resp = client.post(
        "/api/requests/auto-search",
        json={
            "title": "Chernobyl",
            "media_type": "show",
            "year": 2019,
            "request_id": audit.id,
        },
    )
    assert resp.status_code == 200

    db.refresh(audit)
    assert audit.result == "completed"
    assert audit.backend == "pulsarr"
    assert audit.external_id == "rk-chernobyl"


# ---------------------------------------------------------------------------
# Requirement 10: Queue cache invalidation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_auto_search_clears_radarr_and_sonarr_queue_caches(
    client: TestClient, viewer: User, db: Session, mock_radarr, mock_sonarr
):
    """Both radarr.get_queue and sonarr.get_queue caches clear on auto-search."""
    radarr_queue_route = respx.get("http://radarr.test:7878/api/v3/queue").respond(
        json={"records": [{"id": 1, "title": "Old Queue Item"}]}
    )
    sonarr_queue_route = respx.get("http://sonarr.test:8989/api/v3/queue").respond(
        json={"records": [{"id": 2, "title": "Old Show Queue Item"}]}
    )

    # Populate both caches
    assert len(await mock_radarr.get_queue()) == 1
    assert len(await mock_sonarr.get_queue()) == 1
    assert radarr_queue_route.call_count == 1
    assert sonarr_queue_route.call_count == 1

    # Second call hits cache
    await mock_radarr.get_queue()
    await mock_sonarr.get_queue()
    assert radarr_queue_route.call_count == 1
    assert sonarr_queue_route.call_count == 1

    # Trigger auto-search on Radarr
    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Dune", "year": 2021, "tmdbId": 438631}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[{"id": 10, "title": "Dune", "year": 2021, "tmdbId": 438631, "monitored": True, "hasFile": False, "tags": []}]
    )
    respx.get("http://radarr.test:7878/api/v3/tag").respond(json=[])
    respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 401, "name": "MoviesSearch"}
    )

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert resp.status_code == 200

    # Both queue caches must now miss and fetch fresh data
    await mock_radarr.get_queue()
    await mock_sonarr.get_queue()
    assert radarr_queue_route.call_count == 2
    assert sonarr_queue_route.call_count == 2
