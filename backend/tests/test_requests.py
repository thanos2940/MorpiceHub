import asyncio
import json
import logging
import sys
import time

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, User
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture(autouse=True)
def hermetic_downloads(monkeypatch):
    async def fake_dl(user, **_kwargs):
        return {"available": True, "downloads": []}

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)


@pytest.fixture
def linked_viewer(viewer: User, db: Session) -> User:
    viewer.plex_token_encrypted = encrypt_token("user-token-abc")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def other_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-other",
        plex_user_id="2002",
        username="maria",
        locale="el",
        plex_token_encrypted=encrypt_token("other-token-xyz"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture
def stub_plex_discover(monkeypatch):
    calls: list[tuple] = []

    async def fake_search(query, user_token=None, *, media_type=None, limit=6):
        calls.append(("search", query, user_token, media_type))
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-dune-2",
                "guid": "plex://movie/dune2",
                "summary": "Paul Atreides unites with Chani...",
                "thumb": "https://image.tmdb.org/dune2.jpg",
            }
        ]

    async def fake_add(rating_key, token):
        calls.append(("add", rating_key, token))
        return True

    async def fake_remove(rating_key, token):
        calls.append(("remove", rating_key, token))
        return True

    async def fake_watchlist(token, *, limit=50):
        calls.append(("watchlist", token))
        return [
            {
                "title": "Challengers",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-challengers",
                "guid": "plex://movie/challengers",
                "summary": "Tennis romance drama",
                "thumb": "https://image.tmdb.org/challengers.jpg",
            }
        ]

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    return calls


def test_get_my_requests_empty(client: TestClient, linked_viewer: User, stub_plex_discover):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    data = resp.json()
    assert "requests" in data
    # Contains watchlist items
    assert len(data["requests"]) == 1
    assert data["requests"][0]["title"] == "Challengers"
    assert data["requests"][0]["status"] == "queued"


def test_requests_privacy_isolation(client: TestClient, linked_viewer: User, other_user: User, db: Session, stub_plex_discover):
    # Create audit record for linked_viewer
    audit1 = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Severance",
        external_id="rk-sev",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit1)
    db.commit()

    # linked_viewer sees their request
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp1 = client.get("/api/requests/me")
    assert resp1.status_code == 200
    titles_viewer = [r["title"] for r in resp1.json()["requests"]]
    assert "Severance" in titles_viewer

    # other_user does NOT see linked_viewer's request
    client.cookies.set(COOKIE_NAME, issue_session(other_user.id))
    resp2 = client.get("/api/requests/me")
    assert resp2.status_code == 200
    titles_other = [r["title"] for r in resp2.json()["requests"]]
    assert "Severance" not in titles_other


def test_search_media(client: TestClient, linked_viewer: User, stub_plex_discover):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/search", json={"query": "Dune", "media_type": "movie"})
    assert resp.status_code == 200
    candidates = resp.json().get("candidates", [])
    assert len(candidates) == 1
    assert candidates[0]["title"] == "Dune: Part Two"
    assert candidates[0]["rating_key"] == "rk-dune-2"
    assert candidates[0]["existing_status"] is None
    assert candidates[0]["held_reason"] is None
    assert candidates[0]["available_on_server"] is False


def test_search_media_enriches_server_availability_history_and_held_state(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
):
    from app.integrations.pulsarr import pulsarr

    linked_viewer.pulsarr_user_id = "pulsarr-u-1"
    db.add(linked_viewer)
    # Create 55 historical requests so the oldest one is beyond page 1 (limit=50)
    for i in range(55):
        db.add(
            RequestAudit(
                user_id=linked_viewer.id,
                media_type="movie",
                title=f"Older Movie {i}",
                external_id=f"rk-older-{i}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2020}),
            )
        )
    # Add a cancelled audit that must NOT show as existing_status
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Cancelled Dune",
            external_id="rk-cancelled-dune",
            backend="pulsarr",
            result="cancelled",
            detail=json.dumps({"year": 2021}),
        )
    )
    db.commit()

    async def fake_search(query, user_token=None, *, media_type=None, limit=10):
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-dune-2",
                "guid": "plex://movie/dune2",
                "summary": "On Plex",
                "thumb": None,
            },
            {
                "title": "Dune: Prophecy",
                "year": 2024,
                "media_type": "show",
                "rating_key": "rk-dune-prophecy",
                "guid": "plex://show/prophecy",
                "summary": "Held by quota",
                "thumb": None,
            },
            {
                "title": "Older Movie 0",
                "year": 2020,
                "media_type": "movie",
                "rating_key": "rk-older-0",
                "guid": "plex://movie/older0",
                "summary": "Beyond page 1",
                "thumb": None,
            },
            {
                "title": "Cancelled Dune",
                "year": 2021,
                "media_type": "movie",
                "rating_key": "rk-cancelled-dune",
                "guid": "plex://movie/cancelled",
                "summary": "Cancelled",
                "thumb": None,
            },
        ]

    async def fake_radarr_movies():
        return [{"title": "Dune: Part Two", "year": 2024, "hasFile": True, "monitored": True}]

    async def fake_pulsarr_limit(pid):
        return {
            "movie": {"used": 1, "limit": 5, "exceeded": False},
            "show": {"used": 3, "limit": 3, "exceeded": True},
            "any_exceeded": True,
            "pending_items": [
                {
                    "title": "Dune: Prophecy",
                    "year": 2024,
                    "media_type": "show",
                    "rating_key": "rk-dune-prophecy",
                    "status": "quota_exceeded",
                }
            ],
            "watchlist_items": [],
        }

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(radarr, "_configured_override", True, raising=False)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_pulsarr_limit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/search", json={"query": "Dune"})
    assert resp.status_code == 200
    data = resp.json()
    by_rk = {c["rating_key"]: c for c in data["candidates"]}

    assert by_rk["rk-dune-2"]["available_on_server"] is True
    assert by_rk["rk-dune-2"]["existing_status"] == "completed"
    assert by_rk["rk-dune-2"]["held_reason"] is None

    assert by_rk["rk-dune-prophecy"]["available_on_server"] is False
    assert by_rk["rk-dune-prophecy"]["existing_status"] == "held"
    assert by_rk["rk-dune-prophecy"]["held_reason"] == "quota_exceeded"

    assert by_rk["rk-older-0"]["available_on_server"] is False
    assert by_rk["rk-older-0"]["existing_status"] == "queued"
    assert by_rk["rk-older-0"]["held_reason"] is None

    assert by_rk["rk-cancelled-dune"]["available_on_server"] is False
    assert by_rk["rk-cancelled-dune"]["existing_status"] is None
    assert by_rk["rk-cancelled-dune"]["held_reason"] is None


def test_search_media_degrades_gracefully_when_enrichment_fails_or_in_maintenance(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    stub_plex_discover,
    monkeypatch,
):
    from app.integrations.pulsarr import pulsarr

    linked_viewer.pulsarr_user_id = "pulsarr-u-2"
    db.add(linked_viewer)
    db.commit()

    async def failing_radarr_movies():
        raise IntegrationError("radarr", "Radarr offline")

    async def maintenance_pulsarr_limit(pid):
        raise ServiceMaintenanceError("pulsarr")

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", failing_radarr_movies)
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", maintenance_pulsarr_limit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/search", json={"query": "Dune", "media_type": "movie"})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["candidates"]) == 1
    assert data["candidates"][0]["title"] == "Dune: Part Two"
    assert "radarr" in data["degraded"]
    assert "pulsarr" in data["maintenance"]


async def test_search_enrichment_shares_one_budget_when_plex_hangs(
    linked_viewer: User, monkeypatch
):
    from app.routers import requests as requests_router

    async def hang(*args, **kwargs):
        await asyncio.sleep(30)

    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(requests_router, "warm_plex_lookups", hang)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", hang)
    monkeypatch.setattr(requests_router, "_SEARCH_ENRICH_BUDGET_S", 0.3)

    degraded: dict[str, str] = {}
    raw = [
        {"title": f"Movie {i}", "year": 2024, "media_type": "movie", "rating_key": f"rk-{i}"}
        for i in range(10)
    ]
    started = time.monotonic()
    enriched = await requests_router._enrich_search_candidates(
        raw, user=linked_viewer, degraded=degraded, maintenance=[]
    )
    # Per-call timeouts alone would take 11 x 3.5s here.
    assert time.monotonic() - started < 3.0
    assert len(enriched) == 10
    assert all(c["available_on_server"] is False for c in enriched)
    assert "plex" in degraded


def test_create_request(client: TestClient, linked_viewer: User, db: Session, stub_plex_discover):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    payload = {
        "rating_key": "rk-dune-2",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "year": 2024,
        "thumb": "https://image.tmdb.org/dune2.jpg",
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["request"]["title"] == "Dune: Part Two"
    assert data["request"]["status"] == "queued"

    # Verify audit record in DB
    audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_viewer.id)).first()
    assert audit is not None
    assert audit.title == "Dune: Part Two"
    assert audit.result == "submitted"


def test_cancel_request_flow(client: TestClient, linked_viewer: User, other_user: User, db: Session, stub_plex_discover):
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Oppenheimer",
        external_id="rk-opp",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    # other_user tries to cancel linked_viewer's request -> 403 Forbidden
    client.cookies.set(COOKIE_NAME, issue_session(other_user.id))
    forbidden_resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert forbidden_resp.status_code == 403
    assert forbidden_resp.json()["error_code"] == "cancel_forbidden"

    # linked_viewer cancels their own request -> 200 OK
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    ok_resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert ok_resp.status_code == 200
    assert ok_resp.json()["ok"] is True

    # Check status changed in DB
    db.refresh(audit)
    assert audit.result == "cancelled"

    # In /api/requests/me, the status is now cancelled
    me_resp = client.get("/api/requests/me")
    requests_list = me_resp.json()["requests"]
    opp_item = next(r for r in requests_list if r["title"] == "Oppenheimer")
    assert opp_item["status"] == "cancelled"


def test_cancel_nonexistent_request(client: TestClient, linked_viewer: User):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/99999/cancel")
    assert resp.status_code == 404
    assert resp.json()["error_code"] == "request_not_found"


def test_cannot_cancel_completed_request(client: TestClient, linked_viewer: User, db: Session):
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Inception",
        external_id="rk-inc",
        backend="pulsarr",
        result="completed",  # already completed
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 400
    body = resp.json()
    assert body["error_code"] == "request_already_completed"
    assert "already completed" in body["detail"]


def test_cancel_legacy_approved_request_without_files_succeeds(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    checked = {"called": False}

    async def fake_not_complete(**kwargs):
        checked["called"] = True
        return False

    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", fake_not_complete)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Anora",
        external_id="rk-anora",
        backend="pulsarr",
        result="approved",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert checked["called"] is True

    db.refresh(audit)
    assert audit.result == "cancelled"

    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    anora_item = next(r for r in me_resp.json()["requests"] if r["title"] == "Anora")
    assert anora_item["status"] == "cancelled"


def test_cancel_legacy_approved_request_with_server_files_marks_completed(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    async def fake_complete(**kwargs):
        return True

    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", fake_complete)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Inception",
        external_id="rk-inc-complete",
        backend="pulsarr",
        result="approved",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 400
    body = resp.json()
    assert body["error_code"] == "request_already_completed"
    assert "already completed" in body["detail"]

    db.refresh(audit)
    assert audit.result == "completed"


def test_title_matching_accuracy():
    from app.routers.requests import _matches_title

    # Exact matches and variations with year / release tags
    assert _matches_title("Dune: Part Two", "Dune Part Two 2024") is True
    assert _matches_title("Dune Part Two", "Dune.Part.Two.2024.1080p.WEBRip.x264") is True
    assert _matches_title("Severance", "Severance - S02E01") is True
    assert _matches_title("Her", "Her (2013)") is True

    # False positive prevention on short words and substrings
    assert _matches_title("Her", "Sherlock") is False
    assert _matches_title("It", "Split") is False
    assert _matches_title("The", "The Matrix") is False
    assert _matches_title("The Room", "The Matrix") is False
    assert _matches_title("Tar", "Avatar") is False
    assert _matches_title("Air", "Fair Game") is False


def test_get_my_requests_deduplication(client: TestClient, linked_viewer: User, db: Session, stub_plex_discover):
    # Two audit records for the same movie (e.g. cancelled then re-submitted)
    audit1 = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Gladiator II",
        external_id="rk-glad-2",
        backend="pulsarr",
        result="cancelled",
    )
    db.add(audit1)
    db.commit()

    audit2 = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Gladiator II",
        external_id="rk-glad-2",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit2)
    db.commit()

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    requests_list = resp.json()["requests"]

    # Only one entry should appear for Gladiator II, and it should reflect the latest status ("queued")
    glad_items = [r for r in requests_list if r["title"] == "Gladiator II"]
    assert len(glad_items) == 1
    assert glad_items[0]["status"] == "queued"


def test_get_my_requests_fault_tolerance(client: TestClient, linked_viewer: User, monkeypatch, stub_plex_discover):
    # Simulate Radarr raising IntegrationError
    from app.integrations.base import IntegrationError

    async def broken_queue():
        raise IntegrationError("radarr", "Connection timed out")

    monkeypatch.setattr(radarr, "get_queue", broken_queue)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    # Should not raise 500
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    assert "requests" in resp.json()


def test_cancel_wl_request(client: TestClient, linked_viewer: User, stub_plex_discover):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-challengers/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert resp.json()["status"] == "cancelled"


def test_cancel_dl_request_authorized_and_unauthorized(
    client: TestClient, linked_viewer: User, other_user: User, monkeypatch
):
    # Mock Radarr queue with a download tagged for linked_viewer
    async def fake_queue():
        return [
            {
                "id": 101,
                "downloadId": "hash12345",
                "title": "Challengers",
                "movie": {"id": 1, "title": "Challengers", "tags": [42]},
            }
        ]

    deleted_queue_ids = []

    async def fake_delete(queue_id, remove_from_client=True):
        deleted_queue_ids.append(queue_id)
        return True

    async def fake_tag(username):
        return 42 if username == linked_viewer.username else 99

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_queue", fake_queue)
    monkeypatch.setattr(radarr, "get_tag_id_for_user", fake_tag)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)

    # other_user tries to cancel hash12345 -> 403 Forbidden
    client.cookies.set(COOKIE_NAME, issue_session(other_user.id))
    resp1 = client.post("/api/requests/dl-hash12345/cancel")
    assert resp1.status_code == 403

    # linked_viewer cancels hash12345 -> 200 OK
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp2 = client.post("/api/requests/dl-hash12345/cancel")
    assert resp2.status_code == 200
    assert resp2.json()["ok"] is True
    assert 101 in deleted_queue_ids


def test_get_my_requests_considers_downloaded_items_completed(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch, stub_plex_discover
):
    # User submitted Dune: Part Two in the past (result="submitted")
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune: Part Two",
        external_id="rk-dune-2",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()

    # Mock Radarr library: Dune: Part Two hasFile=True
    async def fake_radarr_movies():
        return [
            {"id": 10, "title": "Dune: Part Two", "year": 2024, "hasFile": True}
        ]

    # Mock Plex search: Challengers (from watchlist) is in Plex local library
    async def fake_plex_search(query, limit=8):
        if "Challengers" in query:
            return [{"title": "Challengers", "year": 2024, "media_type": "movie"}]
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(plex, "search", fake_plex_search)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    requests_list = resp.json()["requests"]

    # Both Dune: Part Two and Challengers should be marked completed with 100% progress
    dune = next(r for r in requests_list if r["title"] == "Dune: Part Two")
    assert dune["status"] == "completed"
    assert dune["progress"] == 100.0

    challengers = next(r for r in requests_list if r["title"] == "Challengers")
    assert challengers["status"] == "completed"
    assert challengers["progress"] == 100.0

    # DB audit record for Dune should be updated to completed
    db.refresh(audit)
    assert audit.result == "completed"


def test_create_request_already_available_marks_completed(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch, stub_plex_discover
):
    # Mock Radarr library containing Oppenheimer with hasFile=True
    async def fake_radarr_movies():
        return [
            {"id": 12, "title": "Oppenheimer", "year": 2023, "hasFile": True}
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    payload = {
        "rating_key": "rk-oppenheimer",
        "title": "Oppenheimer",
        "media_type": "movie",
        "year": 2023,
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["request"]["status"] == "completed"
    assert data["request"]["progress"] == 100.0

    # Check database
    audit = db.exec(select(RequestAudit).where(RequestAudit.title == "Oppenheimer")).first()
    assert audit is not None
    assert audit.result == "completed"


def test_cannot_cancel_already_downloaded_item(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Interstellar",
        external_id="rk-interstellar",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()

    # Mock Radarr: Interstellar is downloaded and hasFile=True
    async def fake_radarr_movies():
        return [
            {"id": 99, "title": "Interstellar", "year": 2014, "hasFile": True}
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 400
    assert "Cannot cancel an already completed request" in resp.json()["detail"]

    # Audit in DB should now be marked completed
    db.refresh(audit)
    assert audit.result == "completed"


def test_create_request_does_not_inject_into_arr(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch, stub_plex_discover
):
    called_arr = []

    async def fake_add_movie(*args, **kwargs):
        called_arr.append(("movie", args, kwargs))
        return {"status": "success"}

    async def fake_add_series(*args, **kwargs):
        called_arr.append(("series", args, kwargs))
        return {"status": "success"}

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    payload = {
        "rating_key": "rk-dune-2",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "year": 2024,
        "thumb": "https://image.tmdb.org/dune2.jpg",
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 200
    assert len(called_arr) == 0, "create_request must NOT invoke radarr or sonarr directly"
    data = resp.json()
    assert data["ok"] is True
    assert data["status"] == "ok"
    assert data["message"] == "Request submitted to Plex Watchlist"
    assert data["arr_status"] is None
    assert data["request"]["status"] == "queued"

    audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_viewer.id)).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "submitted"
    assert audit.external_id == "rk-dune-2"
    detail = json.loads(audit.detail)
    assert detail["note"] == "Added to Plex Watchlist"
    assert detail["year"] == 2024
    assert detail["thumb"] == "https://image.tmdb.org/dune2.jpg"


def test_create_request_watchlist_failure_raises_502(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    async def broken_add(rating_key, token):
        raise IntegrationError("plex_discover", "Plex API unreachable")

    monkeypatch.setattr(plex_discover, "add_to_watchlist", broken_add)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    payload = {
        "rating_key": "rk-dune-2",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "year": 2024,
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 502
    assert "Failed to add to Plex watchlist" in resp.json()["detail"]

    # Verify no audit record was written
    audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == linked_viewer.id)).first()
    assert audit is None


def test_create_request_unlinked_viewer_returns_400(
    client: TestClient, viewer: User
):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    payload = {
        "rating_key": "rk-dune-2",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "year": 2024,
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 400
    assert "Plex auth token is missing" in resp.json()["detail"]


def test_create_request_empty_rating_key_returns_400(
    client: TestClient, linked_viewer: User
):
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    payload = {
        "rating_key": "   ",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "year": 2024,
    }
    resp = client.post("/api/requests/create", json=payload)
    assert resp.status_code == 400
    assert "rating_key" in resp.json()["detail"]


def test_get_my_requests_includes_subtitle_metadata_for_completed_items(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    from app.integrations.arr import radarr, sonarr

    async def fake_movies():
        return [
            {
                "title": "Interstellar",
                "year": 2014,
                "tmdbId": 157336,
                "hasFile": True,
                "monitored": True,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/interstellar.jpg"}],
            }
        ]

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9},
                "images": [{"coverType": "poster", "remoteUrl": "https://img/severance.jpg"}],
            }
        ]

    async def fake_watchlist(token):
        return [
            {
                "title": "Interstellar",
                "year": 2014,
                "media_type": "movie",
                "rating_key": "rk-interstellar",
                "thumb": None,
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="show",
            title="Severance",
            external_id="rk-sev",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2022, "season": 1, "episode": 3}),
        )
    )
    db.commit()

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = {item["title"]: item for item in resp.json()["requests"]}

    sev = items["Severance"]
    assert sev["media_type"] == "show"
    assert sev["status"] == "completed"
    assert sev["tvdb_id"] == 371980
    assert sev["tmdb_id"] is None
    assert sev["season"] == 1
    assert sev["episode"] == 3
    assert sev["poster"] == "https://img/severance.jpg"
    assert sev["thumb"] == "https://img/severance.jpg"
    assert sev["has_file"] is True

    movie = items["Interstellar"]
    assert movie["media_type"] == "movie"
    assert movie["status"] == "completed"
    assert movie["tmdb_id"] == 157336
    assert movie["tvdb_id"] is None
    assert movie["season"] is None
    assert movie["episode"] is None
    assert movie["year"] == 2014
    assert movie["poster"] == "https://img/interstellar.jpg"
    assert movie["thumb"] == "https://img/interstellar.jpg"
    assert movie["has_file"] is True


def test_cancel_dl_request_qbittorrent_failure_returns_502_and_preserves_audit(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    from app.integrations.qbittorrent import qbittorrent

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune: Part Two",
        external_id="rk-dune-2",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    async def fake_dl_telemetry(user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-dune-2",
                    "name": "Dune.Part.Two.2024.2160p.UHD.Remux",
                    "clean_title": "Dune: Part Two",
                }
            ],
        }

    delete_calls: list[tuple[str, bool]] = []

    async def fake_delete_torrent(torrent_hash: str, delete_files: bool = True) -> bool:
        delete_calls.append((torrent_hash, delete_files))
        return False

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbittorrent-test:8080")
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrent", fake_delete_torrent)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-hash-dune-2/cancel")

    assert resp.status_code == 502
    assert delete_calls == [("hash-dune-2", True)]

    db.refresh(audit)
    assert audit.result == "submitted"


def test_partial_tv_show_with_active_download_stays_downloading_and_does_not_mutate_audit(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    from app.integrations.arr import radarr, sonarr
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_movies():
        return []

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 3, "episodeCount": 9},
            }
        ]

    async def fake_dl(user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-sev-s02e04",
                    "title": "Severance - S02E04",
                    "clean_title": "Severance - S02E04",
                    "name": "Severance - S02E04",
                    "media_type": "show",
                    "progress": 42.5,
                    "download_speed_human": "5.2 MB/s",
                    "eta_human": "4m",
                    "stuck": False,
                }
            ],
        }

    async def fake_watchlist(token, *, limit=50):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(radarr, "get_queue", lambda: asyncio.sleep(0, result=[]))
    monkeypatch.setattr(sonarr, "get_queue", lambda: asyncio.sleep(0, result=[]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = {item["title"]: item for item in resp.json()["requests"]}
    sev = items["Severance"]
    assert sev["status"] == "downloading"
    assert sev["progress"] == 42.5
    assert sev["download_speed"] == "5.2 MB/s"
    assert sev["eta"] == "4m"

    db.refresh(audit)
    assert audit.result == "submitted"


def test_approved_audit_without_files_is_not_marked_completed(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    from app.integrations.arr import radarr, sonarr
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_empty():
        return []

    async def fake_watchlist(token, *, limit=50):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_empty)
    monkeypatch.setattr(sonarr, "get_library_series", fake_empty)
    monkeypatch.setattr(radarr, "get_queue", fake_empty)
    monkeypatch.setattr(sonarr, "get_queue", fake_empty)
    monkeypatch.setattr(radarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Anora",
        external_id="rk-anora",
        backend="pulsarr",
        result="approved",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    row = next(r for r in resp.json()["requests"] if r["title"] == "Anora")
    assert row["status"] == "queued"
    assert row["progress"] == 0.0

    db.refresh(audit)
    assert audit.result == "approved"


def test_queue_fallback_audit_and_watchlist_rows_surface_stuck_diagnostics(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    from app.integrations import download_health as health
    from app.integrations.arr import radarr, sonarr
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_empty():
        return []

    async def fake_radarr_queue():
        return [
            {
                "id": 101,
                "title": "The.Brutalist.2024.1080p",
                "size": 1000,
                "sizeleft": 0,
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importBlocked",
                "statusMessages": [
                    {"title": "The Brutalist", "messages": ["Not enough free space to import"]}
                ],
                "movie": {"id": 1, "title": "The Brutalist", "year": 2024, "tags": [7]},
            },
            {
                "id": 102,
                "title": "Conclave.2024.1080p",
                "size": 1000,
                "sizeleft": 0,
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importFailed",
                "statusMessages": [
                    {"title": "Conclave", "messages": ["No files found are eligible for import"]}
                ],
                "movie": {"id": 2, "title": "Conclave", "year": 2024, "tags": [7]},
            },
        ]

    async def fake_watchlist(token, *, limit=50):
        return [
            {
                "title": "Conclave",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-conclave",
                "thumb": None,
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_empty)
    monkeypatch.setattr(sonarr, "get_library_series", fake_empty)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fake_empty)
    monkeypatch.setattr(radarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result={7}))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="The Brutalist",
            external_id="rk-brutalist",
            backend="pulsarr",
            result="submitted",
        )
    )
    db.commit()

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = {item["title"]: item for item in resp.json()["requests"]}

    audit_row = items["The Brutalist"]
    assert audit_row["status"] == "stuck"
    assert audit_row["stuck_reason"] == health.NO_SPACE
    assert audit_row["stuck_message"] is not None
    assert audit_row["needs_owner"] is True

    wl_row = items["Conclave"]
    assert wl_row["id"] == "wl-rk-conclave"
    assert wl_row["status"] == "stuck"
    assert wl_row["stuck_reason"] == health.IMPORT_FAILED
    assert wl_row["stuck_message"] is not None
    assert wl_row["needs_owner"] is True


def test_dl_and_wl_rows_use_actual_or_null_created_at_not_user_created_at(
    client: TestClient, linked_viewer: User, monkeypatch
):
    from app.integrations.arr import radarr, sonarr
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_empty():
        return []

    async def fake_dl(user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-no-ts",
                    "title": "Nosferatu",
                    "clean_title": "Nosferatu",
                    "media_type": "movie",
                    "progress": 15.0,
                    "download_speed_human": "2.0 MB/s",
                    "eta_human": "10m",
                    "stuck": False,
                },
                {
                    "hash": "hash-with-ts",
                    "title": "Flow",
                    "clean_title": "Flow",
                    "media_type": "movie",
                    "progress": 50.0,
                    "download_speed_human": "3.0 MB/s",
                    "eta_human": "5m",
                    "stuck": False,
                    "added_on": 1700000000,
                },
            ],
        }

    async def fake_watchlist(token, *, limit=50):
        return [
            {
                "title": "Challengers",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-challengers",
                "thumb": None,
            },
            {
                "title": "Past Lives",
                "year": 2023,
                "media_type": "movie",
                "rating_key": "rk-past-lives",
                "thumb": None,
                "added_at": "2026-01-15T10:30:00+00:00",
            },
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_empty)
    monkeypatch.setattr(sonarr, "get_library_series", fake_empty)
    monkeypatch.setattr(radarr, "get_queue", fake_empty)
    monkeypatch.setattr(sonarr, "get_queue", fake_empty)
    monkeypatch.setattr(radarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = {item["title"]: item for item in resp.json()["requests"]}

    assert items["Nosferatu"]["created_at"] is None
    assert items["Flow"]["created_at"] == "2023-11-14T22:13:20+00:00"
    assert items["Challengers"]["created_at"] is None
    assert items["Past Lives"]["created_at"] == "2026-01-15T10:30:00+00:00"


def test_get_my_requests_dl_row_short_title_resolves_metadata(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Unmatched dl-* rows with short episode-suffixed titles must resolve library metadata."""
    async def fake_series():
        return [
            {
                "title": "You",
                "year": 2018,
                "tvdbId": 342764,
                "monitored": True,
                "statistics": {"episodeFileCount": 10},
                "seasons": [
                    {"seasonNumber": 3, "monitored": True},
                    {"seasonNumber": 4, "monitored": False},
                ],
                "images": [{"coverType": "poster", "remoteUrl": "https://img/you.jpg"}],
            }
        ]

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "dlhash-you",
                    "title": "You - S04E01",
                    "name": "You - S04E01",
                    "clean_title": "You - S04E01",
                    "media_type": "show",
                    "progress": 55.0,
                    "state": "downloading",
                }
            ],
        }

    async def fake_watchlist(_token):
        return []

    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = resp.json()["requests"]
    dl_item = next(r for r in items if r["id"] == "dl-dlhash-you")

    assert dl_item["title"] == "You - S04E01"
    assert dl_item["in_library"] is True
    assert dl_item["monitored"] is True
    assert dl_item["tvdb_id"] == 342764
    assert dl_item["poster"] == "https://img/you.jpg"
    assert dl_item["has_file"] is True


def test_get_my_requests_unmonitored_season_in_monitored_show(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """A request for an unmonitored season of a monitored show must report monitored=False."""
    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 0},
                "seasons": [
                    {"seasonNumber": 1, "monitored": True},
                    {"seasonNumber": 2, "monitored": False},
                ],
                "images": [{"coverType": "poster", "remoteUrl": "https://img/severance.jpg"}],
            }
        ]

    async def fake_watchlist(_token):
        return []

    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="show",
            title="Severance",
            external_id="rk-sev-s2",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2022, "season": 2}),
        )
    )
    db.commit()

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    sev = next(r for r in resp.json()["requests"] if r["title"] == "Severance")
    assert sev["in_library"] is True
    assert sev["season"] == 2
    assert sev["monitored"] is False


def test_get_my_requests_non_pending_queued_item_not_held_when_quota_limited(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """When is_limited_for is True, queued items NOT in pending_items must remain unheld."""
    from app.integrations.pulsarr import pulsarr
    from app.routers.requests import _resolve_held_reason

    limit_summary = {
        "movie": {"exceeded": True, "watchlist_cap_exceeded": False},
        "movie_exceeded": True,
        "show_exceeded": False,
        "any_exceeded": True,
        "pending_items": [
            {"title": "Actually Held Movie", "rating_key": "rk-held", "status": "quota_exceeded"}
        ],
    }

    # Unit check: empty or non-matching pending_items returns None even when quota is exceeded.
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title="Unrelated Queued Movie",
            media_type="movie",
            rating_key="rk-other",
            limit_summary=limit_summary,
        )
        is None
    )
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title="Unrelated Queued Movie",
            media_type="movie",
            rating_key="rk-other",
            limit_summary={**limit_summary, "pending_items": []},
        )
        is None
    )
    # Explicit caller tag still marks the item as held.
    assert (
        _resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title="Explicitly Held Movie",
            media_type="movie",
            rating_key="rk-exp",
            limit_summary={**limit_summary, "pending_items": []},
            explicitly_held=True,
        )
        == "quota_exceeded"
    )

    # End-to-end check on /api/requests/me
    async def fake_resolve_pid(_user, **_kwargs):
        return "pul-42"

    async def fake_limit_summary(_pid):
        return limit_summary

    async def fake_watchlist(_token):
        return [
            {"rating_key": "rk-held", "title": "Actually Held Movie", "media_type": "movie", "year": 2025},
            {"rating_key": "rk-other", "title": "Unrelated Queued Movie", "media_type": "movie", "year": 2025},
        ]

    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr("app.routers.requests.resolve_pulsarr_user_id", fake_resolve_pid)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    by_title = {r["title"]: r for r in resp.json()["requests"]}
    assert by_title["Actually Held Movie"]["held_reason"] == "quota_exceeded"
    assert by_title["Unrelated Queued Movie"]["held_reason"] is None


def test_get_my_requests_dune_not_falsely_completed_by_dune_part_two(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """'Dune' must not be marked completed in RequestAudit when only 'Dune: Part Two' is in Radarr."""
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune",
        external_id="rk-dune-1",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2021}),
    )
    db.add(audit)
    db.commit()

    async def fake_radarr_movies():
        return [
            {"id": 10, "title": "Dune: Part Two", "year": 2024, "tmdbId": 693134, "hasFile": True, "monitored": True}
        ]

    async def fake_watchlist(_token):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    dune = next(r for r in resp.json()["requests"] if r["title"] == "Dune")
    assert dune["status"] == "queued"
    assert dune["has_file"] is False
    assert dune["in_library"] is False

    db.refresh(audit)
    assert audit.result == "submitted"


def test_create_request_partial_tv_show_stays_queued_and_complete_show_is_completed(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """POST /api/requests/create keeps partial TV shows queued and marks complete shows completed."""
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_movies():
        return []

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "episodeCount": 19, "totalEpisodeCount": 19},
            },
            {
                "title": "Chernobyl",
                "year": 2019,
                "tvdbId": 360893,
                "monitored": True,
                "statistics": {"episodeFileCount": 5, "episodeCount": 5, "totalEpisodeCount": 5},
            },
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # Partial TV show -> queued / submitted / watchlist_submitted
    resp_partial = client.post(
        "/api/requests/create",
        json={
            "rating_key": "rk-sev-partial",
            "title": "Severance",
            "media_type": "show",
            "year": 2022,
        },
    )
    assert resp_partial.status_code == 200
    data_partial = resp_partial.json()
    assert data_partial["reason_code"] == "watchlist_submitted"
    assert data_partial["request"]["status"] == "queued"
    assert data_partial["request"]["progress"] == 0.0

    audit_partial = db.get(RequestAudit, data_partial["request_id"])
    assert audit_partial is not None
    assert audit_partial.result == "submitted"

    # Complete TV show -> completed / already_available
    resp_complete = client.post(
        "/api/requests/create",
        json={
            "rating_key": "rk-chernobyl",
            "title": "Chernobyl",
            "media_type": "show",
            "year": 2019,
        },
    )
    assert resp_complete.status_code == 200
    data_complete = resp_complete.json()
    assert data_complete["reason_code"] == "already_available"
    assert data_complete["request"]["status"] == "completed"
    assert data_complete["request"]["progress"] == 100.0

    audit_complete = db.get(RequestAudit, data_complete["request_id"])
    assert audit_complete is not None
    assert audit_complete.result == "completed"


def test_cancel_request_partial_tv_show_clears_sonarr_queue_and_cancels(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """POST /api/requests/{id}/cancel succeeds for partial TV shows, clears Sonarr queue, and sets cancelled."""
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    deleted_queue_ids: list[int] = []

    async def fake_movies():
        return []

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "episodeCount": 19, "totalEpisodeCount": 19},
                "seasons": [
                    {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 9, "episodeCount": 9}},
                    {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "episodeCount": 10}},
                ],
            }
        ]

    async def fake_tags(_username):
        return {7}

    async def fake_queue():
        return [
            {
                "id": 501,
                "downloadId": "hash-sev-s02",
                "series": {"title": "Severance", "tags": [7]},
            }
        ]

    async def fake_delete_queue_item(client_arg, queue_id, record):
        deleted_queue_ids.append(queue_id)

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr("app.routers.requests._delete_arr_queue_item", fake_delete_queue_item)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-s2",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2022, "season": 2}),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert resp.json()["status"] == "cancelled"
    assert deleted_queue_ids == [501]

    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_request_season_scoped_completeness(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """Season-scoped cancel rejects a completed season (400) while allowing an incomplete season (200)."""
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_movies():
        return []

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "episodeCount": 19, "totalEpisodeCount": 19},
                "seasons": [
                    {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 9, "episodeCount": 9}},
                    {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "episodeCount": 10}},
                ],
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda _u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(sonarr, "get_queue", lambda: asyncio.sleep(0, result=[]))

    audit_s1 = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-s1",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2022, "season": 1}),
    )
    audit_s2 = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-s2",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2022, "season": 2}),
    )
    db.add(audit_s1)
    db.add(audit_s2)
    db.commit()
    db.refresh(audit_s1)
    db.refresh(audit_s2)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # Season 1 is complete (9/9) and has no active queue -> 400
    resp_s1 = client.post(f"/api/requests/{audit_s1.id}/cancel")
    assert resp_s1.status_code == 400
    db.refresh(audit_s1)
    assert audit_s1.result == "completed"

    # Season 2 is incomplete (0/10) -> 200 cancelled
    resp_s2 = client.post(f"/api/requests/{audit_s2.id}/cancel")
    assert resp_s2.status_code == 200
    db.refresh(audit_s2)
    assert audit_s2.result == "cancelled"


def test_get_my_requests_partial_tv_show_without_active_download_does_not_mutate_audit(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """GET /api/requests/me keeps partial TV shows queued and preserves audit.result='submitted' when idle."""
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_movies():
        return []

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 3, "episodeCount": 9, "totalEpisodeCount": 9},
            }
        ]

    async def fake_watchlist(_token):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(radarr, "get_queue", lambda: asyncio.sleep(0, result=[]))
    monkeypatch.setattr(sonarr, "get_queue", lambda: asyncio.sleep(0, result=[]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", lambda _u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", lambda _u: asyncio.sleep(0, result=set()))
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-idle",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2022}),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    sev = next(r for r in resp.json()["requests"] if r["title"] == "Severance")
    assert sev["status"] == "queued"
    assert sev["progress"] == 0.0
    # Playable file flag stays True for Plex deep link resolution.
    assert sev["has_file"] is True

    db.refresh(audit)
    assert audit.result == "submitted"


def test_match_queue_record_prefers_worst_severity_then_active_or_importing():
    from app.routers.requests import _match_queue_record

    ep_importing = {
        "id": 101,
        "downloadId": "HASH-EP1",
        "title": "Severance.S02E01.1080p",
        "status": "completed",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "importPending",
        "series": {"id": 8, "title": "Severance"},
    }
    ep_no_space = {
        "id": 102,
        "downloadId": "HASH-EP2",
        "title": "Severance.S02E02.1080p",
        "status": "completed",
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": "importBlocked",
        "statusMessages": [{"title": "x", "messages": ["Not enough free space to import"]}],
        "series": {"id": 8, "title": "Severance"},
    }
    ep_import_failed = {
        "id": 103,
        "downloadId": "HASH-EP3",
        "title": "Severance.S02E03.1080p",
        "status": "completed",
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": "importFailed",
        "statusMessages": [{"title": "x", "messages": ["No files found are eligible for import"]}],
        "series": {"id": 8, "title": "Severance"},
    }

    # Severe failures must outrank an earlier importPending episode.
    assert _match_queue_record("Severance", "show", [], [ep_importing, ep_no_space])["id"] == 102
    assert _match_queue_record("Severance", "show", [], [ep_importing, ep_import_failed])["id"] == 103
    assert _match_queue_record("Severance", "show", [], [ep_import_failed, ep_no_space])["id"] == 102

    # When no record has a diagnosis, prefer downloading or importing over delayed/queued.
    rec_delay = {
        "id": 201,
        "title": "Severance.S02E01.1080p",
        "status": "delay",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "queued",
        "series": {"id": 8, "title": "Severance"},
    }
    rec_importing_status = {
        "id": 202,
        "title": "Severance.S02E02.1080p",
        "status": "importing",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "series": {"id": 8, "title": "Severance"},
    }
    rec_downloading = {
        "id": 203,
        "title": "Severance.S02E03.1080p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "series": {"id": 8, "title": "Severance"},
    }
    assert _match_queue_record("Severance", "show", [], [rec_delay, rec_importing_status])["id"] == 202
    assert _match_queue_record("Severance", "show", [], [rec_delay, rec_downloading])["id"] == 203
    assert _match_queue_record("Severance", "show", [], [rec_delay])["id"] == 201


@pytest.mark.parametrize("include_base_title", [True, False])
def test_requests_me_deduplicates_active_tv_download_against_watchlist(
    client: TestClient, linked_viewer: User, monkeypatch, include_base_title: bool
):
    """Active TV download with episode suffix suppresses the bare-title Plex watchlist row."""
    dl_item = {
        "hash": "hash-sev-ep1",
        "title": "Severance - S02E01",
        "name": "Severance - S02E01",
        "clean_title": "Severance - S02E01",
        "media_type": "show",
        "progress": 55.0,
        "download_speed_human": "5.0 MB/s",
        "eta_human": "2m",
        "stuck": False,
    }
    if include_base_title:
        dl_item["base_title"] = "Severance"

    async def fake_dl(_user):
        return {"available": True, "downloads": [dl_item]}

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-severance",
            }
        ]

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    rows = resp.json()["requests"]

    assert len(rows) == 1
    assert rows[0]["id"] == "dl-hash-sev-ep1"
    assert rows[0]["title"] == "Severance - S02E01"
    assert rows[0]["status"] == "downloading"
    assert not any(r["id"] == "wl-rk-severance" for r in rows)


def test_requests_me_keeps_distinct_episode_downloads_and_suppresses_watchlist_duplicate(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Two distinct episode torrents for the same show are both kept while suppressing wl-<rating_key>."""
    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-sev-ep1",
                    "title": "Severance - S02E01",
                    "clean_title": "Severance - S02E01",
                    "base_title": "Severance",
                    "media_type": "show",
                    "progress": 60.0,
                    "stuck": False,
                },
                {
                    "hash": "hash-sev-ep2",
                    "title": "Severance - S02E02",
                    "clean_title": "Severance - S02E02",
                    "base_title": "Severance",
                    "media_type": "show",
                    "progress": 25.0,
                    "stuck": False,
                },
            ],
        }

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-severance",
            }
        ]

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    rows = resp.json()["requests"]

    assert [r["id"] for r in rows] == ["dl-hash-sev-ep1", "dl-hash-sev-ep2"]
    assert not any(r["id"] == "wl-rk-severance" for r in rows)


def test_cancel_dl_hash_uses_single_hash_lookup_for_403_and_404(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Canceling an unowned or missing dl-<hash> must query only hashes=[dl_hash], never unfiltered."""
    from unittest.mock import AsyncMock

    import httpx
    import respx

    from app.integrations.arr import radarr, sonarr
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-cancel:8080")
    monkeypatch.setattr(qbittorrent, "username", None)
    monkeypatch.setattr(qbittorrent, "_sid", None)
    qbittorrent.get_torrents.cache_clear()
    qbittorrent.get_transfer_info.cache_clear()

    async def empty_user_telemetry(_user):
        return {"available": True, "downloads": []}

    unfiltered_spy = AsyncMock(side_effect=AssertionError("get_all_torrents_summary must not be called"))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", empty_user_telemetry)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", unfiltered_spy)

    seen_params: list[dict[str, str]] = []

    def _responder(request):
        params = dict(request.url.params)
        seen_params.append(params)
        assert "hashes" in params, "Unfiltered /api/v2/torrents/info call is forbidden"
        if params["hashes"] == "otherhash123":
            return httpx.Response(200, json=[{"hash": "otherhash123", "name": "Other.Movie"}])
        return httpx.Response(200, json=[])

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    with respx.mock:
        respx.get("http://qb-cancel:8080/api/v2/torrents/info").mock(side_effect=_responder)

        resp_403 = client.post("/api/requests/dl-OTHERHASH123/cancel")
        assert resp_403.status_code == 403

        resp_404 = client.post("/api/requests/dl-MISSINGHASH999/cancel")
        assert resp_404.status_code == 404

    assert unfiltered_spy.await_count == 0
    assert seen_params == [{"hashes": "otherhash123"}, {"hashes": "missinghash999"}]


def test_cancelled_and_rejected_audits_on_page_one_prioritize_live_watchlist_and_held_reason(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Cancelled/rejected audits on page 1 resolve live watchlist status, held_reason, and plex_url without DB writes."""
    from app.config import settings
    from app.integrations.pulsarr import pulsarr
    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()
    requests_router._resolve_plex_url.cache_clear()

    held_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Held Revival",
        external_id="rk-held-revival",
        backend="pulsarr",
        result="cancelled",
    )
    ready_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Ready Revival",
        external_id="rk-ready-revival",
        backend="pulsarr",
        result="rejected",
    )
    inactive_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Truly Cancelled",
        external_id="rk-truly-cancelled",
        backend="pulsarr",
        result="cancelled",
    )
    db.add_all([held_audit, ready_audit, inactive_audit])
    db.commit()
    for row in (held_audit, ready_audit, inactive_audit):
        db.refresh(row)

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Held Revival",
                "year": 2025,
                "media_type": "movie",
                "rating_key": "rk-held-revival",
                "thumb": "https://img.example/held.jpg",
            },
            {
                "title": "Ready Revival",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-ready-revival",
                "thumb": "https://img.example/ready.jpg",
            },
        ]

    async def fake_limit_summary(_pid):
        return {
            "movie": {"used": 3, "limit": 3, "exceeded": True, "watchlist_cap_exceeded": False},
            "pending_items": [
                {"rating_key": "rk-held-revival", "title": "Held Revival", "status": "quota_exceeded"}
            ],
        }

    async def fake_available(title, year=None, media_type=None, index=None, tmdb_id=None, tvdb_id=None):
        return title == "Ready Revival"

    async def fake_resolve_plex_url(title, year=None, media_type=None):
        if title == "Ready Revival":
            return "https://app.plex.tv/desktop/#!/server/mach-1/details?key=%2Flibrary%2Fmetadata%2F999"
        return None

    fake_resolve_plex_url.cache_has = lambda *_a, **_kw: True

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr:3003")
    monkeypatch.setattr(pulsarr, "api_key", "key")
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(requests_router, "is_media_available_on_server", fake_available)
    monkeypatch.setattr(requests_router, "_resolve_plex_url", fake_resolve_plex_url)
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(settings, "plex_machine_id", "mach-1")

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    by_title = {r["title"]: r for r in resp.json()["requests"]}

    # Live watchlist + Pulsarr hold overrides cancelled audit
    held = by_title["Held Revival"]
    assert held["id"] == str(held_audit.id)
    assert held["status"] == "queued"
    assert held["held_reason"] == "quota_exceeded"
    assert held["year"] == 2025
    assert held["thumb"] == "https://img.example/held.jpg"

    # Live watchlist + available file overrides rejected audit and resolves plex_url
    ready = by_title["Ready Revival"]
    assert ready["id"] == str(ready_audit.id)
    assert ready["status"] == "completed"
    assert ready["progress"] == 100.0
    assert ready["has_file"] is True
    assert ready["plex_url"] == (
        "https://app.plex.tv/desktop/#!/server/mach-1/details?key=%2Flibrary%2Fmetadata%2F999"
    )

    # Inactive cancelled audit stays cancelled
    inactive = by_title["Truly Cancelled"]
    assert inactive["status"] == "cancelled"
    assert inactive["held_reason"] is None

    # No duplicate wl-* entries emitted for page-1 audits
    assert not any(str(r["id"]).startswith("wl-") for r in resp.json()["requests"])

    # No DB write side effects on cancelled/rejected audit rows during GET /me
    db.expire_all()
    assert db.get(RequestAudit, held_audit.id).result == "cancelled"
    assert db.get(RequestAudit, ready_audit.id).result == "rejected"


def test_cancelled_audit_on_page_one_prioritizes_active_download_and_arr_queue(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Cancelled/rejected audits on page 1 reflect live active downloads and user-owned Arr queue records."""
    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()

    dl_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Stuck Revival",
        external_id="rk-stuck-revival",
        backend="pulsarr",
        result="cancelled",
    )
    queue_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Queued Revival",
        external_id="rk-queued-revival",
        backend="pulsarr",
        result="rejected",
    )
    db.add_all([dl_audit, queue_audit])
    db.commit()
    db.refresh(dl_audit)
    db.refresh(queue_audit)

    async def fake_watchlist(_token, *, limit=50):
        return []

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-stuck-revival",
                    "title": "Stuck Revival",
                    "clean_title": "Stuck Revival",
                    "base_title": "Stuck Revival",
                    "media_type": "movie",
                    "progress": 42.5,
                    "download_speed_human": "0 B/s",
                    "eta_human": "unknown",
                    "stuck": True,
                    "stuck_reason": "no_seeds",
                    "stuck_message": "No peers available.",
                }
            ],
        }

    async def fake_radarr_tags(_username):
        return {10}

    async def fake_radarr_queue():
        return [
            {
                "id": 701,
                "title": "Queued Revival 2025",
                "status": "downloading",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 450,
                "timeleft": "00:12:00",
                "movie": {"title": "Queued Revival", "tags": [10]},
            }
        ]

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "base_url", None)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    rows = resp.json()["requests"]
    by_title = {r["title"]: r for r in rows}

    stuck_item = by_title["Stuck Revival"]
    assert stuck_item["id"] == str(dl_audit.id)
    assert stuck_item["status"] == "stuck"
    assert stuck_item["progress"] == 42.5
    assert stuck_item["download_speed"] == "0 B/s"
    assert stuck_item["stuck_reason"] == "no_seeds"

    queue_item = by_title["Queued Revival"]
    assert queue_item["id"] == str(queue_audit.id)
    assert queue_item["status"] == "downloading"
    assert queue_item["progress"] == 55.0
    assert queue_item["eta"] == "00:12:00"

    # Active download consumed by page-1 audit is not duplicated as synthetic dl-*
    assert not any(str(r["id"]).startswith("dl-") for r in rows)


def test_older_page_cancelled_audit_does_not_drop_live_page_one_items_or_skip_plex_warming(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Cancelled/rejected audits on page 2+ do not suppress page-1 live watchlist/download items or Plex warming."""
    from datetime import UTC, datetime, timedelta

    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 3, 1, tzinfo=UTC)

    # Older cancelled/rejected audits that sit on page 2 (offset=50)
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Re-Watchlisted Classic",
            external_id="rk-classic",
            backend="pulsarr",
            result="cancelled",
            created_at=base_time,
        )
    )
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Re-Downloading Classic",
            external_id="rk-redl",
            backend="pulsarr",
            result="rejected",
            created_at=base_time + timedelta(minutes=1),
        )
    )
    # 50 newer completed audits occupying page 1
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=linked_viewer.id,
                media_type="movie",
                title=f"Newer Film {idx:02d}",
                external_id=f"rk-new-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()

    warmed_titles: list[str] = []

    async def spy_warm(titles, gate=None):
        warmed_titles.extend(titles)

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Re-Watchlisted Classic",
                "year": 1999,
                "media_type": "movie",
                "rating_key": "rk-classic",
            }
        ]

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-redl",
                    "title": "Re-Downloading Classic",
                    "clean_title": "Re-Downloading Classic",
                    "base_title": "Re-Downloading Classic",
                    "media_type": "movie",
                    "progress": 33.0,
                    "stuck": False,
                }
            ],
        }

    monkeypatch.setattr(requests_router, "warm_plex_lookups", spy_warm)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me?limit=50&offset=0")
    assert resp.status_code == 200
    body = resp.json()
    assert body["has_more"] is True

    by_id = {r["id"]: r for r in body["requests"]}
    assert "wl-rk-classic" in by_id
    assert by_id["wl-rk-classic"]["status"] == "queued"
    assert "dl-hash-redl" in by_id
    assert by_id["dl-hash-redl"]["status"] == "downloading"
    assert by_id["dl-hash-redl"]["progress"] == 33.0

    assert "Re-Watchlisted Classic" in warmed_titles
    assert "Re-Downloading Classic" in warmed_titles


def test_older_page_active_and_stuck_non_cancelled_audits_pinned_on_page_one(
    client: TestClient, linked_viewer: User, other_user: User, db: Session, monkeypatch
):
    """Active/stuck downloads & user-scoped queue items for page-2 non-cancelled audits pin on page 1 with real audit_id."""
    from datetime import UTC, datetime, timedelta

    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 3, 1, tzinfo=UTC)

    # 5 older requests that will sit on page 2 (offset=50..54):
    # 1. Non-cancelled movie actively downloading in qBittorrent
    active_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Older Active Movie",
        external_id="rk-older-active",
        backend="pulsarr",
        result="submitted",
        created_at=base_time,
    )
    # 2. Non-cancelled movie stuck in Radarr queue (tagged for linked_viewer)
    stuck_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Older Stuck Movie",
        external_id="rk-older-stuck",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=1),
    )
    # 3. Completed TV show past row 50 with a newly downloading season
    ongoing_show = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Older Ongoing Show",
        external_id="rk-older-show",
        backend="pulsarr",
        result="completed",
        created_at=base_time + timedelta(minutes=2),
    )
    # 4. Idle older request still on Plex watchlist — must NOT duplicate onto page 1
    idle_watchlist_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Older Idle Watchlist Movie",
        external_id="rk-older-idle-wl",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=3),
    )
    # 5. Another user's older request whose movie is in Radarr queue with another user's tag
    other_user_movie = RequestAudit(
        user_id=other_user.id,
        media_type="movie",
        title="Other User Downloading Movie",
        external_id="rk-other-dl",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=4),
    )
    # 6. Viewer's older movie in Radarr queue tagged ONLY for another user (not linked_viewer)
    untagged_queue_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Untagged Queue Movie",
        external_id="rk-untagged-q",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=5),
    )
    db.add_all(
        [
            active_movie,
            stuck_movie,
            ongoing_show,
            idle_watchlist_movie,
            other_user_movie,
            untagged_queue_movie,
        ]
    )

    # 50 newer completed audits occupying page 1
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=linked_viewer.id,
                media_type="movie",
                title=f"Page One Film {idx:02d}",
                external_id=f"rk-p1-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()
    db.refresh(active_movie)
    db.refresh(stuck_movie)
    db.refresh(ongoing_show)
    db.refresh(idle_watchlist_movie)

    warmed_titles: list[str] = []

    async def spy_warm(titles, gate=None):
        warmed_titles.extend(titles)

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-older-movie",
                    "title": "Older Active Movie",
                    "clean_title": "Older Active Movie",
                    "base_title": "Older Active Movie",
                    "media_type": "movie",
                    "progress": 64.5,
                    "download_speed_human": "8.4 MB/s",
                    "eta_human": "4m 12s",
                    "stuck": False,
                },
                {
                    "hash": "hash-older-show-s04",
                    "title": "Older Ongoing Show - S04E01",
                    "clean_title": "Older Ongoing Show - S04E01",
                    "base_title": "Older Ongoing Show",
                    "media_type": "show",
                    "season": 4,
                    "progress": 27.0,
                    "download_speed_human": "3.1 MB/s",
                    "eta_human": "11m",
                    "stuck": False,
                },
            ],
        }

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Older Idle Watchlist Movie",
                "year": 2020,
                "media_type": "movie",
                "rating_key": "rk-older-idle-wl",
            }
        ]

    async def fake_radarr_queue():
        return [
            {
                "id": 901,
                "title": "Older Stuck Movie",
                "movie": {"title": "Older Stuck Movie", "tags": [7]},
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [{"title": "Import failed", "messages": ["No files found"]}],
                "size": 1000,
                "sizeleft": 200,
                "timeleft": "00:00:00",
            },
            {
                "id": 902,
                "title": "Untagged Queue Movie",
                "movie": {"title": "Untagged Queue Movie", "tags": [999]},
                "status": "downloading",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "timeleft": "00:10:00",
            },
            {
                "id": 903,
                "title": "Other User Downloading Movie",
                "movie": {"title": "Other User Downloading Movie", "tags": [999]},
                "status": "downloading",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 400,
                "timeleft": "00:08:00",
            },
        ]

    async def fake_radarr_tags(_username):
        return {7}

    async def fake_sonarr_queue():
        return []

    async def fake_sonarr_tags(_username):
        return set()

    monkeypatch.setattr(requests_router, "warm_plex_lookups", spy_warm)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me?limit=50&offset=0")
    assert resp.status_code == 200
    body = resp.json()
    assert body["has_more"] is True

    rows = body["requests"]
    by_title = {r["title"]: r for r in rows}

    # 1. Older active movie is pinned with real audit_id and live telemetry
    assert "Older Active Movie" in by_title
    pinned_movie = by_title["Older Active Movie"]
    assert pinned_movie["id"] == str(active_movie.id)
    assert pinned_movie["audit_id"] == active_movie.id
    assert pinned_movie["status"] == "downloading"
    assert pinned_movie["progress"] == 64.5
    assert pinned_movie["download_speed"] == "8.4 MB/s"
    assert pinned_movie["eta"] == "4m 12s"

    # 2. Older stuck movie from user-scoped Radarr queue is pinned with stuck metadata
    assert "Older Stuck Movie" in by_title
    pinned_stuck = by_title["Older Stuck Movie"]
    assert pinned_stuck["id"] == str(stuck_movie.id)
    assert pinned_stuck["audit_id"] == stuck_movie.id
    assert pinned_stuck["status"] == "stuck"
    assert pinned_stuck["stuck_reason"] is not None

    # 3. Older completed TV show with newly downloading season is pinned with real audit_id
    assert "Older Ongoing Show" in by_title
    pinned_show = by_title["Older Ongoing Show"]
    assert pinned_show["id"] == str(ongoing_show.id)
    assert pinned_show["audit_id"] == ongoing_show.id
    assert pinned_show["status"] == "downloading"
    assert pinned_show["progress"] == 27.0
    assert pinned_show["download_speed"] == "3.1 MB/s"
    assert pinned_show["eta"] == "11m"

    # 4. No synthetic dl-* duplicates for pinned older audits
    assert not any(str(r["id"]).startswith("dl-") for r in rows)

    # 5. Idle older watchlist item does NOT duplicate onto page 1
    assert "Older Idle Watchlist Movie" not in by_title
    assert not any(r["id"] == "wl-rk-older-idle-wl" for r in rows)

    # 6. Multi-user scoping: untagged / other-user queue items are NOT pinned
    assert "Untagged Queue Movie" not in by_title
    assert "Other User Downloading Movie" not in by_title

    # 7. Pinned older titles were included in Plex lookup warming
    assert "Older Active Movie" in warmed_titles
    assert "Older Stuck Movie" in warmed_titles
    assert "Older Ongoing Show" in warmed_titles

    # 8. Historical offset > 0 pagination remains fixed-size and returns the 5 older audits
    page2_resp = client.get("/api/requests/me?limit=50&offset=50")
    assert page2_resp.status_code == 200
    page2_body = page2_resp.json()
    assert page2_body["has_more"] is False
    assert len(page2_body["requests"]) == 5
    assert {r["title"] for r in page2_body["requests"]} == {
        "Older Active Movie",
        "Older Stuck Movie",
        "Older Ongoing Show",
        "Older Idle Watchlist Movie",
        "Untagged Queue Movie",
    }


def test_cancel_shadowed_cancelled_audit_cleans_up_live_watchlist_and_arr_queue(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Cancelling a shadowed cancelled/rejected audit removes live watchlist + Arr queue items; inactive returns alreadyCancelled."""
    shadowed_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Re-Added Movie",
        external_id="rk-readded-movie",
        backend="pulsarr",
        result="cancelled",
    )
    shadowed_show = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Re-Added Show",
        external_id="rk-readded-show",
        backend="pulsarr",
        result="rejected",
    )
    inactive_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Long Gone Movie",
        external_id="rk-long-gone",
        backend="pulsarr",
        result="cancelled",
    )
    db.add_all([shadowed_movie, shadowed_show, inactive_movie])
    db.commit()
    for row in (shadowed_movie, shadowed_show, inactive_movie):
        db.refresh(row)

    removed_watchlist: list[str] = []
    deleted_radarr_ids: list[int] = []
    deleted_sonarr_ids: list[int] = []

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Re-Added Movie",
                "year": 2025,
                "media_type": "movie",
                "rating_key": "rk-readded-movie",
            }
        ]

    async def fake_remove_watchlist(rating_key, _token):
        removed_watchlist.append(rating_key)
        return True

    async def fake_radarr_tags(_username):
        return {5}

    async def fake_radarr_queue():
        return [
            {
                "id": 901,
                "title": "Re-Added Movie 2025",
                "movie": {"title": "Re-Added Movie", "tags": [5]},
            }
        ]

    async def fake_radarr_delete(queue_id, **_kwargs):
        deleted_radarr_ids.append(queue_id)
        return True

    async def fake_sonarr_tags(_username):
        return {8}

    async def fake_sonarr_queue():
        return [
            {
                "id": 902,
                "title": "Re-Added Show S01E01",
                "series": {"title": "Re-Added Show", "tags": [8]},
            }
        ]

    async def fake_sonarr_delete(queue_id, **_kwargs):
        deleted_sonarr_ids.append(queue_id)
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_radarr_delete)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_sonarr_delete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # 1. Shadowed cancelled movie -> removes watchlist + deletes Radarr queue item
    resp1 = client.post(f"/api/requests/{shadowed_movie.id}/cancel")
    assert resp1.status_code == 200
    body1 = resp1.json()
    assert body1["ok"] is True
    assert body1["status"] == "cancelled"
    assert body1["message_key"] == "requests.cancelSuccess"
    assert removed_watchlist == ["rk-readded-movie"]
    assert deleted_radarr_ids == [901]

    # 2. Shadowed rejected show with Sonarr queue only -> deletes Sonarr queue item, skips watchlist remove
    resp2 = client.post(f"/api/requests/{shadowed_show.id}/cancel")
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["ok"] is True
    assert body2["status"] == "cancelled"
    assert body2["message_key"] == "requests.cancelSuccess"
    assert removed_watchlist == ["rk-readded-movie"]
    assert deleted_sonarr_ids == [902]
    db.refresh(shadowed_show)
    assert shadowed_show.result == "cancelled"

    # 3. Truly inactive cancelled movie -> idempotent alreadyCancelled, no upstream deletes
    resp3 = client.post(f"/api/requests/{inactive_movie.id}/cancel")
    assert resp3.status_code == 200
    body3 = resp3.json()
    assert body3["ok"] is True
    assert body3["status"] == "cancelled"
    assert body3["message_key"] == "requests.alreadyCancelled"
    assert removed_watchlist == ["rk-readded-movie"]
    assert deleted_radarr_ids == [901]
    assert deleted_sonarr_ids == [902]


def test_cancel_synthetic_radarr_movie_download_deletes_queue_and_cancels_audit(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Canceling a hashless Radarr movie via dl-synth-* deletes its queue record and cancels audits."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    record = {
        "id": 401,
        "downloadId": "",
        "title": "Dune.Part.Two.2024.2160p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 400,
        "movie": {"id": 12, "title": "Dune: Part Two", "year": 2024, "tags": [10]},
    }
    delete_calls: list[tuple[int, bool, bool]] = []

    async def fake_radarr_queue():
        return [record]

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        delete_calls.append((queue_id, remove_from_client, blocklist))
        return True

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    # Default telemetry must not expose _arr_records; include_queue_records=True must attach them.
    public_telemetry = asyncio.run(get_filtered_download_telemetry(linked_viewer))
    assert len(public_telemetry["downloads"]) == 1
    assert "_arr_records" not in public_telemetry["downloads"][0]

    internal_telemetry = asyncio.run(
        get_filtered_download_telemetry(linked_viewer, include_queue_records=True)
    )
    assert internal_telemetry["downloads"][0]["_arr_records"] == [record]

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    rows = me_resp.json()["requests"]
    assert len(rows) == 1
    synth_id = rows[0]["id"]
    assert synth_id.startswith("dl-synth-")

    # Create a matching RequestAudit to verify _cancel_matching_audits marks it cancelled.
    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune: Part Two",
        external_id="rk-dune-synth",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    cancel_resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert cancel_resp.status_code == 200
    body = cancel_resp.json()
    assert body["ok"] is True
    assert body["id"] == synth_id
    assert body["status"] == "cancelled"
    assert body["message_key"] == "requests.cancelSuccess"

    assert delete_calls == [(401, True, False)]
    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_synthetic_sonarr_season_pack_deletes_all_episode_records(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Canceling a multi-episode hashless Sonarr season pack deletes every backing queue record."""
    records = [
        {
            "id": 500 + ep,
            "downloadId": "",
            "title": "Severance.S02.1080p.WEB-DL",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 2000,
            "sizeleft": 1000,
            "series": {"id": 8, "title": "Severance", "year": 2022, "tags": [15]},
            "episode": {"seasonNumber": 2, "episodeNumber": ep},
        }
        for ep in (1, 2, 3)
    ]
    deleted_ids: list[int] = []
    seen_include_queue_records: list[bool] = []

    async def fake_telemetry(_user, *, include_queue_records: bool = False):
        seen_include_queue_records.append(include_queue_records)
        item = {
            "hash": "",
            "title": "Severance - S02 (3 episodes)",
            "name": "Severance - S02 (3 episodes)",
            "clean_title": "Severance - S02 (3 episodes)",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 50.0,
            "stuck": False,
        }
        if include_queue_records:
            item["_arr_records"] = list(records)
        return {"available": True, "downloads": [item]}

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        deleted_ids.append(queue_id)
        return True

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    rows = me_resp.json()["requests"]
    assert len(rows) == 1
    synth_id = rows[0]["id"]
    assert synth_id.startswith("dl-synth-")
    assert "3 episodes" in rows[0]["title"]

    cancel_resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["message_key"] == "requests.cancelSuccess"
    assert deleted_ids == [501, 502, 503]
    assert seen_include_queue_records == [False, True]


def test_cancel_synthetic_stuck_record_blocklists_on_delete(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Canceling a stuck hashless record passes blocklist=True to delete_queue_item."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    stuck_record = {
        "id": 601,
        "downloadId": "",
        "title": "Oppenheimer.2023.1080p",
        "status": "completed",
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": "importFailed",
        "statusMessages": [{"title": "Import", "messages": ["No files found are eligible for import"]}],
        "size": 1000,
        "sizeleft": 0,
        "movie": {"id": 22, "title": "Oppenheimer", "year": 2023, "tags": [10]},
    }
    delete_calls: list[tuple[int, bool, bool]] = []

    async def fake_radarr_queue():
        return [stuck_record]

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        delete_calls.append((queue_id, remove_from_client, blocklist))
        return True

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    rows = me_resp.json()["requests"]
    assert len(rows) == 1
    assert rows[0]["status"] == "stuck"
    synth_id = rows[0]["id"]
    assert synth_id.startswith("dl-synth-")

    cancel_resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert cancel_resp.status_code == 200
    assert delete_calls == [(601, True, True)]


def test_cancel_synthetic_download_cross_user_isolation_returns_404(
    client: TestClient, linked_viewer: User, other_user: User, monkeypatch
):
    """Another user cannot cancel a hashless download and receives HTTP 404 without leaking existence."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    record = {
        "id": 701,
        "downloadId": "",
        "title": "Arrival.2016.1080p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 500,
        "movie": {"id": 31, "title": "Arrival", "year": 2016, "tags": [10]},
    }
    delete_calls: list[int] = []

    async def fake_radarr_queue():
        return [record]

    async def fake_radarr_tags(username: str):
        if username == linked_viewer.username.lower():
            return {10}
        return {20}

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        delete_calls.append(queue_id)
        return True

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    # Owner discovers the synthetic ID
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    synth_id = me_resp.json()["requests"][0]["id"]
    assert synth_id.startswith("dl-synth-")

    # Other user attempts to cancel it -> 404 and nothing deleted
    client.cookies.set(COOKIE_NAME, issue_session(other_user.id))
    resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert resp.status_code == 404
    assert delete_calls == []


def test_cancel_synthetic_missing_id_returns_404_without_raw_hash_fallback(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """A missing dl-synth-* ID returns HTTP 404 and never falls through to raw-hash lookups."""
    from unittest.mock import AsyncMock

    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")

    radarr_queue_spy = AsyncMock(side_effect=AssertionError("radarr.get_queue must not be called"))
    sonarr_queue_spy = AsyncMock(side_effect=AssertionError("sonarr.get_queue must not be called"))
    qb_torrents_spy = AsyncMock(side_effect=AssertionError("qbittorrent.get_torrents must not be called"))

    monkeypatch.setattr(radarr, "get_queue", radarr_queue_spy)
    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue_spy)
    monkeypatch.setattr(qbittorrent, "get_torrents", qb_torrents_spy)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-synth-deadbeef1234/cancel")
    assert resp.status_code == 404
    assert radarr_queue_spy.await_count == 0
    assert sonarr_queue_spy.await_count == 0
    assert qb_torrents_spy.await_count == 0


def test_cancel_synthetic_delete_failure_returns_502(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """If deleting all backing queue records fails, cancel_request returns HTTP 502."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    record = {
        "id": 801,
        "downloadId": "",
        "title": "Blade.Runner.2049.2017.1080p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 500,
        "movie": {"id": 41, "title": "Blade Runner 2049", "year": 2017, "tags": [10]},
    }

    async def fake_radarr_queue():
        return [record]

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def failing_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        return False

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", failing_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    synth_id = me_resp.json()["requests"][0]["id"]
    assert synth_id.startswith("dl-synth-")

    resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert resp.status_code == 502
    assert resp.json()["error_code"] == "download_cancel_failed"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: ServiceMaintenanceError("radarr"),
        lambda: CircuitBreakerOpenError("radarr", retry_after=42),
        lambda: IntegrationError("radarr", "HTTP 500: upstream boom", status_code=500),
    ],
)
async def test_arr_delete_queue_item_preserves_integration_errors(monkeypatch, exc_factory):
    """BaseArrClient.delete_queue_item re-raises IntegrationError subclasses instead of returning False."""
    exc = exc_factory()

    async def fail_request(*args, **kwargs):
        raise exc

    monkeypatch.setattr(radarr, "request", fail_request)
    with pytest.raises(type(exc)):
        await radarr.delete_queue_item(123, remove_from_client=True)


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("plex-discover", retry_after=35), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("plex-discover", "HTTP 500: http://internal-plex:32400 token=secret123", status_code=500), 502, "watchlist_remove_failed", False),
    ],
)
def test_cancel_audit_propagates_plex_watchlist_integration_errors_and_preserves_audit(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """Audit cancel aborts status commit and maps IntegrationError when Plex Watchlist removal fails."""
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)

    async def not_complete(**kwargs):
        return False

    async def fail_remove(_rk: str, _token: str):
        raise exc_factory()

    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", not_complete)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Arrival",
        external_id="rk-arrival",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == expected_status
    body = resp.json()
    assert body["error_code"] == expected_code
    assert "internal-plex" not in body["detail"]
    assert "secret123" not in body["detail"]
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "35"
    else:
        assert "retry-after" not in resp.headers

    db.refresh(audit)
    assert audit.result == "submitted"


@pytest.mark.parametrize(
    ("exc_factory", "expect_warning"),
    [
        (lambda: CircuitBreakerOpenError("radarr", retry_after=25), False),
        (
            lambda: IntegrationError(
                "radarr", "HTTP 502: http://radarr-lan:7878 apikey=abc", status_code=502
            ),
            True,
        ),
    ],
)
def test_cancel_audit_reports_radarr_queue_inspection_errors_as_partial_failure(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    stub_plex_discover,
    monkeypatch,
    caplog,
    exc_factory,
    expect_warning: bool,
):
    """A Radarr outage or open circuit breaker must not block cancelling the Watchlist request:
    the request is cancelled and the response flags the cleanup gap; open circuit breakers do not emit WARNING logs."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fail_tags(_username: str):
        raise exc_factory()

    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_tags)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Inception",
        external_id="rk-inception",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["partial_failure"] is True
    assert body["failed_services"] == ["radarr"]
    assert body["message_key"] == "requests.cancelPartialWarning"
    assert "radarr-lan" not in str(body)
    warnings = [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]
    assert bool(warnings) is expect_warning

    db.refresh(audit)
    assert audit.result == "cancelled"


@pytest.mark.parametrize(
    ("delete_behavior", "expect_warning"),
    [
        (lambda: CircuitBreakerOpenError("sonarr", retry_after=18), False),
        (lambda: IntegrationError("sonarr", "HTTP 500: upstream error", status_code=500), True),
        (None, True),
    ],
)
def test_cancel_audit_reports_sonarr_queue_delete_failures_as_partial_failure(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    stub_plex_discover,
    monkeypatch,
    caplog,
    delete_behavior,
    expect_warning: bool,
):
    """When Sonarr cannot drop the queue item, the Watchlist request is still
    cancelled and the response names Sonarr as the service left to clean up."""
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fake_tags(_username: str):
        return {7}

    async def fake_queue():
        return [
            {
                "id": 901,
                "downloadId": "hash-andor",
                "series": {"title": "Andor", "tags": [7]},
            }
        ]

    async def fail_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        if delete_behavior is None:
            return False
        raise delete_behavior()

    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fail_delete)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Andor",
        external_id="rk-andor",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["partial_failure"] is True
    assert body["failed_services"] == ["sonarr"]
    warnings = [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]
    assert bool(warnings) is expect_warning

    db.refresh(audit)
    assert audit.result == "cancelled"


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("radarr"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("radarr", retry_after=45), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("radarr", "HTTP 500: upstream error", status_code=500), 502, "download_cancel_failed", False),
    ],
)
def test_cancel_synthetic_telemetry_outage_maps_integration_errors(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """dl-synth- cancel maps telemetry maintenance/breaker/integration errors instead of returning 404."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fail_queue():
        raise exc_factory()

    async def fake_tags(_username: str):
        return {10}

    monkeypatch.setattr(radarr, "get_queue", fail_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-synth-deadbeef1234/cancel")
    assert resp.status_code == expected_status
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "45"


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("radarr"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("radarr", retry_after=30), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("radarr", "HTTP 500: upstream error", status_code=500), 502, "download_cancel_failed", False),
    ],
)
def test_cancel_synthetic_delete_maps_integration_errors(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """dl-synth- cancel maps IntegrationError raised by delete_queue_item."""
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    record = {
        "id": 802,
        "downloadId": "",
        "title": "Dune.Part.Two.2024.1080p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 500,
        "movie": {"id": 42, "title": "Dune: Part Two", "year": 2024, "tags": [10]},
    }

    async def fake_radarr_queue():
        return [record]

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def failing_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        raise exc_factory()

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", failing_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    synth_id = me_resp.json()["requests"][0]["id"]
    assert synth_id.startswith("dl-synth-")

    resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert resp.status_code == expected_status
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "30"


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("radarr"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("radarr", retry_after=50), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("radarr", "HTTP 500: upstream error", status_code=500), 502, "download_cancel_failed", False),
    ],
)
def test_cancel_dl_hash_propagates_arr_outage_instead_of_404_or_403(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """dl-<hash> cancel propagates Radarr IntegrationError instead of falling through to 404 or false 403."""
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")

    async def fail_radarr_queue():
        raise exc_factory()

    async def fake_radarr_tags(_username: str):
        return {10}

    async def qb_torrents(hashes=None):
        # Even if qBittorrent still sees the hash, we must not return false 403 while Radarr is down.
        return [{"hash": "abc123def"}]

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(qbittorrent, "get_torrents", qb_torrents)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-abc123def/cancel")
    assert resp.status_code == expected_status
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "50"


@pytest.mark.parametrize(
    ("delete_behavior", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("sonarr"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("sonarr", retry_after=22), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("sonarr", "HTTP 500: upstream error", status_code=500), 502, "download_cancel_failed", False),
        (None, 502, "download_cancel_failed", False),
    ],
)
def test_cancel_dl_hash_checks_arr_delete_result_and_errors(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    delete_behavior,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """dl-<hash> cancel never returns 200 or 404 when _delete_arr_queue_item fails or raises."""
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fake_tags(_username: str):
        return {7}

    async def fake_queue():
        return [
            {
                "id": 777,
                "downloadId": "hash-sonarr-fail",
                "series": {"title": "Silo", "tags": [7]},
            }
        ]

    async def fail_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        if delete_behavior is None:
            return False
        raise delete_behavior()

    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fail_delete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-hash-sonarr-fail/cancel")
    assert resp.status_code == expected_status
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "22"


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("qbittorrent"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("qbittorrent", retry_after=19), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("qbittorrent", "HTTP 500: upstream error", status_code=500), 502, "download_cancel_failed", False),
    ],
)
def test_cancel_dl_hash_propagates_qbittorrent_integration_errors(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """dl-<hash> cancel propagates qBittorrent IntegrationError subclasses via map_integration_error."""
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")

    async def owned_telemetry(_user, **_kwargs):
        return {"available": True, "downloads": [{"hash": "qbhash999", "clean_title": "Oppenheimer"}]}

    async def fail_delete_torrent(_hash: str, delete_files: bool = True):
        raise exc_factory()

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", owned_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrent", fail_delete_torrent)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-qbhash999/cancel")
    assert resp.status_code == expected_status
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "19"


@pytest.mark.parametrize(
    ("exc_factory", "expected_status", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), 503, "service_in_maintenance", False),
        (lambda: CircuitBreakerOpenError("plex-discover", retry_after=60), 503, "service_temporarily_unavailable", True),
        (lambda: IntegrationError("plex-discover", "HTTP 502: http://plex-internal:32400 token=xyz", status_code=502), 502, "watchlist_remove_failed", False),
    ],
)
def test_cancel_wl_propagates_plex_integration_errors(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    exc_factory,
    expected_status: int,
    expected_code: str,
    expect_retry_after: bool,
):
    """wl-<rating_key> cancel maps maintenance, open circuit breaker, and generic IntegrationError."""

    async def fail_remove(_rk: str, _token: str):
        raise exc_factory()

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-42/cancel")
    assert resp.status_code == expected_status
    body = resp.json()
    assert body["error_code"] == expected_code
    assert "plex-internal" not in body["detail"]
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "60"



def test_cancel_wl_request_tears_down_radarr_and_cancels_matching_audits(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """Cancelling a healthy wl-* movie removes watchlist entry, deletes user-owned Radarr queue item, and cancels audits."""
    delete_calls: list[tuple[int, bool, bool]] = []

    async def fake_user_tags(username):
        return {42} if username == linked_viewer.username else set()

    async def fake_queue():
        return [
            {
                "id": 701,
                "downloadId": "hash-challengers-ok",
                "title": "Challengers.2024.1080p",
                "status": "downloading",
                "movie": {"id": 10, "title": "Challengers", "tags": [42]},
            }
        ]

    async def fake_delete(queue_id, remove_from_client=True, blocklist=False):
        delete_calls.append((queue_id, remove_from_client, blocklist))
        return True

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_queue)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)

    audit_by_ext = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Challengers",
        external_id="rk-challengers",
        backend="pulsarr",
        result="submitted",
    )
    audit_by_title = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Challengers",
        external_id=None,
        backend="radarr",
        result="submitted",
    )
    db.add(audit_by_ext)
    db.add(audit_by_title)
    db.commit()
    db.refresh(audit_by_ext)
    db.refresh(audit_by_title)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-challengers/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == "wl-rk-challengers"
    assert body["status"] == "cancelled"
    assert body["partial_failure"] is False
    assert body["warning"] is None
    assert body["message_key"] == "requests.cancelSuccess"

    assert ("remove", "rk-challengers", "user-token-abc") in stub_plex_discover
    assert delete_calls == [(701, True, False)]

    db.refresh(audit_by_ext)
    db.refresh(audit_by_title)
    assert audit_by_ext.result == "cancelled"
    assert audit_by_title.result == "cancelled"


def test_cancel_wl_request_stuck_sonarr_item_blocklists_on_delete(
    client: TestClient, linked_viewer: User, stub_plex_discover, monkeypatch
):
    """Cancelling a stuck wl-* show deletes the Sonarr queue item with remove_from_client=True and blocklist=True."""
    delete_calls: list[tuple[int, bool, bool]] = []

    async def fake_watchlist(token, *, limit=50):
        return [
            {
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-severance",
            }
        ]

    async def fake_user_tags(username):
        return {11} if username == linked_viewer.username else set()

    async def fake_queue():
        return [
            {
                "id": 808,
                "downloadId": "hash-sev-stuck",
                "title": "Severance.S02E01.1080p",
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [
                    {"title": "Import failed", "messages": ["Not a preferred word or sample file"]}
                ],
                "series": {"id": 55, "title": "Severance", "tags": [11]},
            }
        ]

    async def fake_delete(queue_id, remove_from_client=True, blocklist=False):
        delete_calls.append((queue_id, remove_from_client, blocklist))
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_delete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-severance/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert delete_calls == [(808, True, True)]


def test_cancel_wl_request_multi_user_isolation(
    client: TestClient, linked_viewer: User, other_user: User, stub_plex_discover, monkeypatch
):
    """Cancelling a wl-* request never deletes Radarr, Sonarr, or qBittorrent downloads owned by another user."""
    from app.integrations.qbittorrent import qbittorrent

    radarr_deleted: list[int] = []
    qb_deleted: list[str] = []

    async def fake_user_tags(username):
        return {42} if username == linked_viewer.username else {99}

    async def fake_radarr_queue():
        return [
            {
                "id": 901,
                "downloadId": "hash-other-user",
                "title": "Challengers.2024.1080p",
                "movie": {"id": 10, "title": "Challengers", "tags": [99]},
            }
        ]

    async def fake_radarr_delete(queue_id, remove_from_client=True, blocklist=False):
        radarr_deleted.append(queue_id)
        return True

    async def fake_filtered_telemetry(u):
        # Filtered telemetry for linked_viewer contains no torrents owned by other_user
        assert u.id == linked_viewer.id
        return {"available": True, "downloads": []}

    async def fake_qb_delete(dl_hash, delete_files=True):
        qb_deleted.append(dl_hash)
        return True

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_radarr_delete)
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_filtered_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrent", fake_qb_delete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-challengers/cancel")
    assert resp.status_code == 200
    assert resp.json()["partial_failure"] is False
    assert radarr_deleted == []
    assert qb_deleted == []


def test_cancel_wl_request_qbittorrent_fallback_and_audit_title_fallback(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """Falls back to RequestAudit title when watchlist omits item and deletes lingering user-owned qBittorrent torrent."""
    from app.integrations.qbittorrent import qbittorrent

    qb_deleted: list[tuple[str, bool]] = []

    async def empty_watchlist(token, *, limit=50):
        return []

    async def fake_radarr_tags(_username):
        return {42}

    async def empty_radarr_queue():
        return []

    async def fake_filtered_telemetry(u):
        assert u.id == linked_viewer.id
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "abc987hash",
                    "name": "Dune.Part.Two.2024.1080p.WEB-DL",
                    "clean_title": "Dune Part Two",
                }
            ],
        }

    async def fake_qb_delete(dl_hash, delete_files=True):
        qb_deleted.append((dl_hash, delete_files))
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", empty_radarr_queue)
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_filtered_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrent", fake_qb_delete)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune: Part Two",
        external_id="rk-dune-missing",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-dune-missing/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert qb_deleted == [("abc987hash", True)]

    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_wl_request_partial_failure_returns_warning_metadata(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch
):
    """When Plex Watchlist removal succeeds but Radarr/qBittorrent fails, returns structured partial-failure metadata."""
    from app.integrations.qbittorrent import qbittorrent

    async def broken_radarr_queue():
        raise IntegrationError("radarr", "Connection refused")

    async def fake_radarr_tags(_username):
        return {42}

    async def broken_telemetry(_user):
        return {
            "available": False,
            "downloads": [],
            "degraded": {"qbittorrent": "Connection timed out"},
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", broken_radarr_queue)
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", broken_telemetry)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Challengers",
        external_id="rk-challengers",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-challengers/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == "wl-rk-challengers"
    assert body["status"] == "cancelled"
    assert body["partial_failure"] is True
    assert isinstance(body["warning"], str) and body["warning"]
    assert body["failed_services"] == ["radarr", "qbittorrent"]
    assert body["message_key"] == "requests.cancelPartialWarning"
    assert ("remove", "rk-challengers", "user-token-abc") in stub_plex_discover

    db.refresh(audit)
    assert audit.result == "cancelled"



def test_completed_movie_audit_surfaces_live_download_and_queue_telemetry(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Removed movies with historical completed audits show live downloading/importing/stuck telemetry without mutating DB."""
    from app.integrations.plex import plex
    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()

    dl_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Re-Requested Movie",
        external_id="rk-rereq-dl",
        backend="pulsarr",
        result="completed",
    )
    importing_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Importing Again",
        external_id="rk-rereq-imp",
        backend="pulsarr",
        result="completed",
    )
    stuck_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Stuck Re-Request",
        external_id="rk-rereq-stuck",
        backend="pulsarr",
        result="completed",
    )
    still_on_server = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Still On Plex",
        external_id="rk-still-plex",
        backend="pulsarr",
        result="completed",
    )
    db.add_all([dl_movie, importing_movie, stuck_movie, still_on_server])
    db.commit()
    for row in (dl_movie, importing_movie, stuck_movie, still_on_server):
        db.refresh(row)

    async def fake_radarr_library():
        return [{"title": "Still On Plex", "year": 2024, "hasFile": True, "monitored": True}]

    async def fake_radarr_tags(_username):
        return {7}

    async def fake_radarr_queue():
        return [
            {
                "id": 701,
                "title": "Stuck Re-Request 2024",
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [{"title": "Import failed", "messages": ["No files found"]}],
                "size": 1000,
                "sizeleft": 0,
                "timeleft": "00:00:00",
                "movie": {"title": "Stuck Re-Request", "tags": [7]},
            }
        ]

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-rereq-dl",
                    "title": "Re-Requested Movie",
                    "clean_title": "Re-Requested Movie",
                    "base_title": "Re-Requested Movie",
                    "media_type": "movie",
                    "state": "downloading",
                    "progress": 47.5,
                    "download_speed_human": "12.4 MB/s",
                    "eta_human": "4m 10s",
                    "stuck": False,
                },
                {
                    "hash": "hash-rereq-imp",
                    "title": "Importing Again",
                    "clean_title": "Importing Again",
                    "base_title": "Importing Again",
                    "media_type": "movie",
                    "state": "importing",
                    "progress": 99.0,
                    "download_speed_human": "0 B/s",
                    "eta_human": "0s",
                    "stuck": False,
                },
            ],
        }

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Still On Plex",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-still-plex",
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_library)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    by_title = {r["title"]: r for r in resp.json()["requests"]}

    assert by_title["Re-Requested Movie"]["status"] == "downloading"
    assert by_title["Re-Requested Movie"]["progress"] == 47.5
    assert by_title["Re-Requested Movie"]["download_speed"] == "12.4 MB/s"
    assert by_title["Re-Requested Movie"]["eta"] == "4m 10s"

    assert by_title["Importing Again"]["status"] == "importing"
    assert by_title["Importing Again"]["progress"] == 99.0

    assert by_title["Stuck Re-Request"]["status"] == "stuck"
    assert by_title["Stuck Re-Request"]["stuck_reason"] is not None

    assert by_title["Still On Plex"]["status"] == "completed"
    assert by_title["Still On Plex"]["progress"] == 100.0

    # Historical RequestAudit rows are never mutated during GET /requests/me
    for row in (dl_movie, importing_movie, stuck_movie, still_on_server):
        db.refresh(row)
        assert row.result == "completed"


def test_completed_movie_and_show_rewatchlisted_surface_queued_and_held_reason(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Re-watchlisted removed movies and shows with completed audits return queued and surface held_reason."""
    from app.integrations.plex import plex
    from app.integrations.pulsarr import pulsarr
    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()
    linked_viewer.pulsarr_user_id = "pul-viewer"
    db.add(linked_viewer)

    rewl_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Removed Movie",
        external_id="rk-rem-movie",
        backend="pulsarr",
        result="completed",
    )
    rewl_show = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Removed Show",
        external_id="rk-rem-show",
        backend="pulsarr",
        result="completed",
    )
    inactive_movie = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Old Finished Movie",
        external_id="rk-old-fin",
        backend="pulsarr",
        result="completed",
    )
    db.add_all([rewl_movie, rewl_show, inactive_movie])
    db.commit()
    for row in (rewl_movie, rewl_show, inactive_movie):
        db.refresh(row)

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Removed Movie",
                "year": 2023,
                "media_type": "movie",
                "rating_key": "rk-rem-movie",
            },
            {
                "title": "Removed Show",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-rem-show",
            },
        ]

    async def fake_quota(_pid):
        return {
            "movie": {"used": 5, "limit": 5, "exceeded": True, "watchlist_cap_exceeded": False},
            "show": {"used": 1, "limit": 5, "exceeded": False, "watchlist_cap_exceeded": True},
            "pending_items": [
                {"rating_key": "rk-rem-movie", "title": "Removed Movie", "status": "quota_exceeded"},
                {"rating_key": "rk-rem-show", "title": "Removed Show", "status": "pending"},
            ],
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_quota)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    by_title = {r["title"]: r for r in resp.json()["requests"]}

    assert by_title["Removed Movie"]["status"] == "queued"
    assert by_title["Removed Movie"]["progress"] == 0.0
    assert by_title["Removed Movie"]["held_reason"] == "quota_exceeded"

    assert by_title["Removed Show"]["status"] == "queued"
    assert by_title["Removed Show"]["progress"] == 0.0
    assert by_title["Removed Show"]["held_reason"] == "watchlist_cap"

    assert by_title["Old Finished Movie"]["status"] == "completed"
    assert by_title["Old Finished Movie"]["progress"] == 100.0
    assert by_title["Old Finished Movie"]["held_reason"] is None

    for row in (rewl_movie, rewl_show, inactive_movie):
        db.refresh(row)
        assert row.result == "completed"


def test_completed_audit_falls_back_to_completed_when_arr_or_plex_availability_degraded(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Transient Arr or Plex outages fall back to completed (100%) instead of flipping watchlisted audits to queued."""
    from app.integrations.plex import plex
    from app.routers import requests as requests_router

    requests_router.build_availability_index.cache_clear()

    movie_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Outage Safe Movie",
        external_id="rk-outage-movie",
        backend="pulsarr",
        result="completed",
    )
    show_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Outage Safe Show",
        external_id="rk-outage-show",
        backend="pulsarr",
        result="completed",
    )
    db.add_all([movie_audit, show_audit])
    db.commit()

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Outage Safe Movie",
                "year": 2021,
                "media_type": "movie",
                "rating_key": "rk-outage-movie",
            },
            {
                "title": "Outage Safe Show",
                "year": 2021,
                "media_type": "show",
                "rating_key": "rk-outage-show",
            },
        ]

    async def broken_radarr_library():
        raise IntegrationError("radarr", "Connection refused")

    async def empty_radarr_queue():
        return []

    async def empty_radarr_tags(_username):
        return set()

    async def broken_plex_search(_query, *, limit=8):
        raise IntegrationError("plex", "Plex unreachable")

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", broken_radarr_library)
    monkeypatch.setattr(radarr, "get_queue", empty_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", empty_radarr_tags)
    monkeypatch.setattr(plex, "search", broken_plex_search)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    by_title = {r["title"]: r for r in resp.json()["requests"]}

    # Radarr + Plex degraded -> movie falls back to completed
    assert by_title["Outage Safe Movie"]["status"] == "completed"
    assert by_title["Outage Safe Movie"]["progress"] == 100.0
    # Plex degraded -> show also falls back to completed
    assert by_title["Outage Safe Show"]["status"] == "completed"
    assert by_title["Outage Safe Show"]["progress"] == 100.0


def test_cancel_completed_audit_allows_rewatchlisted_absent_from_plex_and_rejects_complete(
    client: TestClient, linked_viewer: User, owner: User, db: Session, monkeypatch
):
    """Cancelling a completed audit succeeds when absent from Plex and on Watchlist, and rejects with 400 when still complete."""
    from app.routers import requests as requests_router

    rewatchlisted_absent = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Maintainerr Removed Movie",
        external_id="rk-maint-removed",
        backend="pulsarr",
        result="completed",
    )
    still_complete = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Still Complete Movie",
        external_id="rk-still-complete",
        backend="pulsarr",
        result="completed",
    )
    not_rewatchlisted = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Not Rewatchlisted Movie",
        external_id="rk-not-rewl",
        backend="pulsarr",
        result="completed",
    )
    other_users_completed = RequestAudit(
        user_id=owner.id,
        media_type="movie",
        title="Admin Completed Movie",
        external_id="rk-admin-comp",
        backend="pulsarr",
        result="completed",
    )
    db.add_all([rewatchlisted_absent, still_complete, not_rewatchlisted, other_users_completed])
    db.commit()
    for row in (rewatchlisted_absent, still_complete, not_rewatchlisted, other_users_completed):
        db.refresh(row)

    removed_watchlist: list[str] = []

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Maintainerr Removed Movie",
                "year": 2022,
                "media_type": "movie",
                "rating_key": "rk-maint-removed",
            },
            {
                "title": "Still Complete Movie",
                "year": 2022,
                "media_type": "movie",
                "rating_key": "rk-still-complete",
            },
        ]

    async def fake_remove_watchlist(rating_key, _token):
        removed_watchlist.append(rating_key)
        return True

    async def fake_is_complete(**kwargs):
        return kwargs.get("title") == "Still Complete Movie"

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_is_complete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # 1. Absent from Plex + present on Watchlist -> cancelled and removed from Watchlist
    resp_ok = client.post(f"/api/requests/{rewatchlisted_absent.id}/cancel")
    assert resp_ok.status_code == 200
    assert resp_ok.json()["ok"] is True
    assert resp_ok.json()["status"] == "cancelled"
    assert removed_watchlist == ["rk-maint-removed"]
    db.refresh(rewatchlisted_absent)
    assert rewatchlisted_absent.result == "cancelled"

    # 2. Still complete on Plex (even if on Watchlist) -> HTTP 400 request_already_completed
    resp_complete = client.post(f"/api/requests/{still_complete.id}/cancel")
    assert resp_complete.status_code == 400
    assert resp_complete.json()["error_code"] == "request_already_completed"
    assert removed_watchlist == ["rk-maint-removed"]
    db.refresh(still_complete)
    assert still_complete.result == "completed"

    # 3. Not on Watchlist and no Arr queue -> HTTP 400 request_already_completed
    resp_no_wl = client.post(f"/api/requests/{not_rewatchlisted.id}/cancel")
    assert resp_no_wl.status_code == 400
    assert resp_no_wl.json()["error_code"] == "request_already_completed"
    db.refresh(not_rewatchlisted)
    assert not_rewatchlisted.result == "completed"

    # 4. Ownership scoping preserved -> HTTP 403 cancel_forbidden
    resp_forbidden = client.post(f"/api/requests/{other_users_completed.id}/cancel")
    assert resp_forbidden.status_code == 403
    assert resp_forbidden.json()["error_code"] == "cancel_forbidden"


@pytest.mark.parametrize(
    ("service_name", "media_type", "title", "external_id"),
    [
        ("radarr", "movie", "Inception", "rk-inception-maint"),
        ("sonarr", "show", "Andor", "rk-andor-maint"),
        ("qbittorrent", "movie", "Interstellar", "rk-interstellar-maint"),
    ],
)
def test_cancel_audit_records_maintenance_without_partial_failure_or_warning(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    stub_plex_discover,
    monkeypatch,
    caplog,
    service_name: str,
    media_type: str,
    title: str,
    external_id: str,
):
    """Planned maintenance on Radarr, Sonarr, or qBittorrent during audit cancel
    returns partial_failure=False, records maintenance_services, and emits zero WARNING logs."""
    monkeypatch.setattr(
        radarr, "base_url", "http://radarr-test:7878" if service_name == "radarr" else None
    )
    monkeypatch.setattr(radarr, "api_key", "test-key" if service_name == "radarr" else None)
    monkeypatch.setattr(
        sonarr, "base_url", "http://sonarr-test:8989" if service_name == "sonarr" else None
    )
    monkeypatch.setattr(sonarr, "api_key", "test-key" if service_name == "sonarr" else None)
    monkeypatch.setattr(
        qbittorrent, "base_url", "http://qb-test:8080" if service_name == "qbittorrent" else None
    )

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type=media_type,
        title=title,
        external_id=external_id,
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    set_service_maintenance(service_name, True)
    try:
        with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
            resp = client.post(f"/api/requests/audit-{audit.id}/cancel")
    finally:
        set_service_maintenance(service_name, False)

    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert body["warning"] is None
    assert body["maintenance_services"] == [service_name]
    assert "failed_services" not in body
    assert body["message_key"] == "requests.cancelMaintenanceNote"
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_wl_request_maintenance_telemetry_records_maintenance_without_warning(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    stub_plex_discover,
    monkeypatch,
    caplog,
):
    """When Radarr raises ServiceMaintenanceError and download telemetry reports maintenance=True,
    wl-* cancel returns partial_failure=False with maintenance_services and zero WARNING logs."""
    async def maint_radarr_tags(_username: str):
        raise ServiceMaintenanceError("radarr")

    async def maint_telemetry(_user):
        return {
            "available": False,
            "maintenance": True,
            "downloads": [],
        }

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "get_user_tag_ids", maint_radarr_tags)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", maint_telemetry)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Challengers",
        external_id="rk-challengers-maint",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post("/api/requests/wl-rk-challengers-maint/cancel")

    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert body["warning"] is None
    assert body["maintenance_services"] == ["radarr", "qbittorrent"]
    assert "failed_services" not in body
    assert body["message_key"] == "requests.cancelMaintenanceNote"
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    db.refresh(audit)
    assert audit.result == "cancelled"


@pytest.mark.parametrize(
    ("second_delete_behavior", "expect_partial_failure", "expect_warning_log"),
    [
        (
            lambda: IntegrationError("sonarr", "HTTP 503: upstream error", status_code=503),
            True,
            True,
        ),
        (
            lambda: CircuitBreakerOpenError("sonarr", retry_after=30),
            True,
            False,
        ),
        (
            None,
            True,
            True,
        ),
        (
            lambda: ServiceMaintenanceError("sonarr"),
            False,
            False,
        ),
    ],
)
def test_cancel_synthetic_multi_record_reports_partial_failure_or_maintenance(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    caplog,
    second_delete_behavior,
    expect_partial_failure: bool,
    expect_warning_log: bool,
):
    """Multi-record dl-synth-* cancel reports partial_failure=True when one record succeeds and
    another fails, or maintenance_services without partial_failure when another hits maintenance."""
    from app.integrations.downloads import get_filtered_download_telemetry

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(qbittorrent, "base_url", None)

    records = [
        {
            "id": 911,
            "downloadId": "",
            "title": "Severance.S02.1080p.WEB-DL",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 400,
            "series": {"id": 88, "title": "Severance", "year": 2022, "tags": [12]},
            "episode": {"seasonNumber": 2, "episodeNumber": 1},
        },
        {
            "id": 912,
            "downloadId": "",
            "title": "Severance.S02.1080p.WEB-DL",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 600,
            "series": {"id": 88, "title": "Severance", "year": 2022, "tags": [12]},
            "episode": {"seasonNumber": 2, "episodeNumber": 2},
        },
    ]

    async def fake_telemetry(_user, *, include_queue_records: bool = False):
        item = {
            "hash": "",
            "title": "Severance - S02 (2 episodes)",
            "name": "Severance - S02 (2 episodes)",
            "clean_title": "Severance - S02 (2 episodes)",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 50.0,
            "stuck": False,
        }
        if include_queue_records:
            item["_arr_records"] = list(records)
        return {"available": True, "downloads": [item]}

    async def partial_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        if queue_id == 911:
            return True
        if second_delete_behavior is None:
            return False
        raise second_delete_behavior()

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(sonarr, "delete_queue_item", partial_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_resp = client.get("/api/requests/me")
    assert me_resp.status_code == 200
    synth_id = me_resp.json()["requests"][0]["id"]
    assert synth_id.startswith("dl-synth-")

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post(f"/api/requests/{synth_id}/cancel")

    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == synth_id
    assert body["status"] == "cancelled"
    if expect_partial_failure:
        assert body["partial_failure"] is True
        assert body["failed_services"] == ["sonarr"]
        assert body["message_key"] == "requests.cancelPartialWarning"
    else:
        assert body["partial_failure"] is False
        assert body["warning"] is None
        assert body["maintenance_services"] == ["sonarr"]
        assert "failed_services" not in body
        assert body["message_key"] == "requests.cancelMaintenanceNote"

    warnings = [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]
    assert bool(warnings) is expect_warning_log


def test_cancel_request_qbittorrent_teardown_protects_opposite_media_type(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """Cancelling a movie request must never delete a same-title TV show torrent in
    qBittorrent (and vice versa), while still deleting matching-type and untyped torrents.
    """
    movie_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Fargo",
        external_id="rk-fargo-movie",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 1996}),
    )
    show_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Fargo",
        external_id="rk-fargo-show",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2014}),
    )
    db.add(movie_audit)
    db.add(show_audit)
    db.commit()
    db.refresh(movie_audit)
    db.refresh(show_audit)

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))

    active_downloads = [
        {
            "hash": "hash-fargo-movie",
            "title": "Fargo (1996)",
            "clean_title": "Fargo (1996)",
            "base_title": "Fargo",
            "media_type": "movie",
        },
        {
            "hash": "hash-fargo-show",
            "title": "Fargo - S01E01",
            "clean_title": "Fargo - S01E01",
            "base_title": "Fargo",
            "media_type": "show",
        },
        {
            "hash": "hash-fargo-untyped",
            "title": "Fargo 1080p WEB-DL",
            "clean_title": "Fargo",
            "media_type": None,
        },
    ]

    async def fake_telemetry(_user):
        return {"available": True, "downloads": list(active_downloads)}

    deleted_calls: list[tuple[list[str], bool]] = []

    async def fake_delete_torrents(hashes: list[str], *, delete_files: bool = False):
        deleted_calls.append((list(hashes), delete_files))
        return True

    async def fake_remove_wl(_token, _rk):
        return True

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrents", fake_delete_torrents)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_wl)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # 1. Cancel the movie request -> deletes movie + untyped torrents, spares show torrent
    resp_movie = client.post(f"/api/requests/{movie_audit.id}/cancel")
    assert resp_movie.status_code == 200
    assert deleted_calls == [(["hash-fargo-movie", "hash-fargo-untyped"], True)]

    # 2. Cancel the show request -> deletes show + untyped torrents, spares movie torrent
    deleted_calls.clear()
    resp_show = client.post(f"/api/requests/{show_audit.id}/cancel")
    assert resp_show.status_code == 200
    assert deleted_calls == [(["hash-fargo-show", "hash-fargo-untyped"], True)]


@pytest.mark.parametrize(
    ("exc_factory", "expect_partial_failure", "expect_warning_log"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), False, False),
        (lambda: CircuitBreakerOpenError("plex-discover", retry_after=45), True, False),
        (
            lambda: IntegrationError(
                "plex-discover",
                "HTTP 502: http://plex-internal:32400 token=secret123",
                status_code=502,
            ),
            True,
            True,
        ),
    ],
)
def test_cancel_audit_tears_down_active_downloads_when_plex_watchlist_unavailable(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
    caplog,
    exc_factory,
    expect_partial_failure: bool,
    expect_warning_log: bool,
):
    """Audit cancel still tears down Radarr and qBittorrent downloads when Plex Discover fails."""
    radarr_deleted: list[int] = []
    qb_deleted: list[tuple[list[str], bool]] = []

    async def fake_user_tags(username: str):
        return {42} if username == linked_viewer.username else set()

    async def fake_radarr_queue():
        return [
            {
                "id": 701,
                "downloadId": "hash-arr-701",
                "title": "Dune.Part.Two.2024.1080p",
                "movie": {"title": "Dune: Part Two", "tags": [42]},
            }
        ]

    async def fake_radarr_delete(
        queue_id: int, remove_from_client: bool = True, blocklist: bool = False
    ):
        radarr_deleted.append(queue_id)
        return True

    async def fake_telemetry(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-lingering-702",
                    "clean_title": "Dune: Part Two",
                    "title": "Dune: Part Two",
                    "name": "Dune.Part.Two.2024.REMUX",
                }
            ],
        }

    async def fake_qb_delete(hashes: list[str], delete_files: bool = True):
        qb_deleted.append((list(hashes), delete_files))
        return True

    async def fail_remove(_rk: str, _token: str):
        raise exc_factory()

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_radarr_delete)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrents", fake_qb_delete)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Dune: Part Two",
        external_id="rk-dune-2",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post(f"/api/requests/{audit.id}/cancel")

    assert resp.status_code == 200
    assert radarr_deleted == [701]
    assert qb_deleted == [(["hash-lingering-702"], True)]

    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == str(audit.id)
    assert body["status"] == "cancelled"
    assert "plex-internal" not in str(body)
    assert "secret123" not in str(body)
    assert "Removed from Watchlist" not in (body.get("warning") or "")
    assert "Removed from your Watchlist" not in (body.get("message") or "")
    if expect_partial_failure:
        assert body["partial_failure"] is True
        assert body["failed_services"] == ["plex_watchlist"]
        assert body["message_key"] == "requests.cancelPartialWarning"
    else:
        assert body["partial_failure"] is False
        assert body["warning"] is None
        assert body["maintenance_services"] == ["plex_watchlist"]
        assert "failed_services" not in body
        assert body["message_key"] == "requests.cancelMaintenanceNote"

    warnings = [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]
    assert bool(warnings) is expect_warning_log

    db.refresh(audit)
    assert audit.result == "cancelled"


@pytest.mark.parametrize(
    ("exc_factory", "expect_partial_failure"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), False),
        (lambda: CircuitBreakerOpenError("plex-discover", retry_after=30), True),
    ],
)
def test_cancel_cancelled_audit_defers_watchlist_lookup_error_when_active_queue_exists(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
    caplog,
    exc_factory,
    expect_partial_failure: bool,
):
    """A previously cancelled audit with an active Sonarr queue still tears down the queue when
    plex_discover.get_watchlist and remove_from_watchlist raise maintenance/circuit-breaker errors."""
    sonarr_deleted: list[int] = []

    async def fail_watchlist(_token: str, *, limit: int = 50):
        raise exc_factory()

    async def fail_remove(_rk: str, _token: str):
        raise exc_factory()

    async def fake_user_tags(username: str):
        return {9} if username == linked_viewer.username else set()

    async def fake_sonarr_queue():
        return [
            {
                "id": 815,
                "downloadId": "hash-sonarr-815",
                "title": "Severance.S02E01.1080p",
                "series": {"title": "Severance", "tags": [9]},
            }
        ]

    async def fake_sonarr_delete(
        queue_id: int, remove_from_client: bool = True, blocklist: bool = False
    ):
        sonarr_deleted.append(queue_id)
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", fail_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_sonarr_delete)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-severance",
        backend="pulsarr",
        result="cancelled",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post(f"/api/requests/{audit.id}/cancel")

    assert resp.status_code == 200
    assert sonarr_deleted == [815]
    body = resp.json()
    assert body["ok"] is True
    assert body["status"] == "cancelled"
    if expect_partial_failure:
        assert body["partial_failure"] is True
        assert body["failed_services"] == ["plex_watchlist"]
    else:
        assert body["partial_failure"] is False
        assert body["maintenance_services"] == ["plex_watchlist"]
    assert not [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]


@pytest.mark.parametrize(
    ("exc_factory", "expected_code", "expect_retry_after"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), "service_in_maintenance", False),
        (
            lambda: CircuitBreakerOpenError("plex-discover", retry_after=40),
            "service_temporarily_unavailable",
            True,
        ),
    ],
)
def test_cancel_cancelled_audit_without_active_queue_propagates_watchlist_lookup_error(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
    exc_factory,
    expected_code: str,
    expect_retry_after: bool,
):
    """A previously cancelled audit with no active queue still returns HTTP 503 when
    plex_discover.get_watchlist fails with maintenance or an open circuit breaker."""

    async def fail_watchlist(_token: str, *, limit: int = 50):
        raise exc_factory()

    monkeypatch.setattr(plex_discover, "get_watchlist", fail_watchlist)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="No Queue Movie",
        external_id="rk-no-queue",
        backend="pulsarr",
        result="cancelled",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post(f"/api/requests/{audit.id}/cancel")

    assert resp.status_code == 503
    assert resp.json()["error_code"] == expected_code
    if expect_retry_after:
        assert resp.headers.get("retry-after") == "40"
    else:
        assert "retry-after" not in resp.headers


@pytest.mark.parametrize(
    ("exc_factory", "expect_partial_failure", "expect_warning_log"),
    [
        (lambda: ServiceMaintenanceError("plex-discover"), False, False),
        (lambda: CircuitBreakerOpenError("plex-discover", retry_after=50), True, False),
        (
            lambda: IntegrationError("plex-discover", "HTTP 502: bad gateway", status_code=502),
            True,
            True,
        ),
    ],
)
def test_cancel_wl_tears_down_active_downloads_when_plex_watchlist_unavailable(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
    caplog,
    exc_factory,
    expect_partial_failure: bool,
    expect_warning_log: bool,
):
    """wl-* cancel tears down active downloads via RequestAudit fallback when Plex Discover fails."""
    radarr_deleted: list[int] = []

    async def fail_watchlist(_token: str, *, limit: int = 50):
        raise exc_factory()

    async def fail_remove(_rk: str, _token: str):
        raise exc_factory()

    async def fake_user_tags(username: str):
        return {42} if username == linked_viewer.username else set()

    async def fake_radarr_queue():
        return [
            {
                "id": 905,
                "downloadId": "hash-wl-905",
                "title": "Oppenheimer.2023.2160p",
                "movie": {"title": "Oppenheimer", "tags": [42]},
            }
        ]

    async def fake_radarr_delete(
        queue_id: int, remove_from_client: bool = True, blocklist: bool = False
    ):
        radarr_deleted.append(queue_id)
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", fail_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_radarr_delete)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Oppenheimer",
        external_id="rk-oppenheimer",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post("/api/requests/wl-rk-oppenheimer/cancel")

    assert resp.status_code == 200
    assert radarr_deleted == [905]
    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == "wl-rk-oppenheimer"
    assert body["status"] == "cancelled"
    assert "Removed from Watchlist" not in (body.get("warning") or "")
    assert "Removed from your Watchlist" not in (body.get("message") or "")
    if expect_partial_failure:
        assert body["partial_failure"] is True
        assert body["failed_services"] == ["plex_watchlist"]
        assert body["message_key"] == "requests.cancelPartialWarning"
    else:
        assert body["partial_failure"] is False
        assert body["warning"] is None
        assert body["maintenance_services"] == ["plex_watchlist"]
        assert "failed_services" not in body
        assert body["message_key"] == "requests.cancelMaintenanceNote"

    warnings = [
        r for r in caplog.records if r.name == "app.routers.requests" and r.levelno >= logging.WARNING
    ]
    assert bool(warnings) is expect_warning_log

    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_wl_with_audit_fallback_but_no_downloads_preserves_error_and_audit(
    client: TestClient,
    linked_viewer: User,
    db: Session,
    monkeypatch,
):
    """When a wl-* cancel has a matching audit but removes zero downloads, Plex removal failure
    still returns HTTP 503 and leaves the RequestAudit row untouched."""

    async def fail_watchlist(_token: str, *, limit: int = 50):
        raise ServiceMaintenanceError("plex-discover")

    async def fail_remove(_rk: str, _token: str):
        raise ServiceMaintenanceError("plex-discover")

    monkeypatch.setattr(plex_discover, "get_watchlist", fail_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fail_remove)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Watchlist Only Movie",
        external_id="rk-wl-only",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/wl-rk-wl-only/cancel")

    assert resp.status_code == 503
    assert resp.json()["error_code"] == "service_in_maintenance"
    db.refresh(audit)
    assert audit.result == "submitted"


def test_get_my_requests_preserves_queued_paused_status_and_arr_eta(
    client: TestClient, linked_viewer: User, db: Session, monkeypatch
):
    """/api/requests/me maps queued/paused matched_dl and unmatched downloads to 'queued' and preserves ETAs."""
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Queued Audit Movie",
            external_id="rk-queued-audit",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2025}),
        )
    )
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Paused Audit Movie",
            external_id="rk-paused-audit",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2025}),
        )
    )
    db.add(
        RequestAudit(
            user_id=linked_viewer.id,
            media_type="movie",
            title="Live Idle Audit Movie",
            external_id="rk-live-idle-audit",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2025}),
        )
    )
    db.commit()

    async def fake_telemetry(_user, **_kwargs):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "hash-queued-audit",
                    "name": "Queued Audit Movie (2025)",
                    "title": "Queued Audit Movie (2025)",
                    "base_title": "Queued Audit Movie",
                    "year": 2025,
                    "media_type": "movie",
                    "progress": 10.0,
                    "download_speed": 0,
                    "download_speed_human": "0 B/s",
                    "has_live_speed": False,
                    "eta": 930,
                    "eta_human": "15m 30s",
                    "state": "queued",
                    "stuck": False,
                },
                {
                    "hash": "hash-paused-audit",
                    "name": "Paused Audit Movie (2025)",
                    "title": "Paused Audit Movie (2025)",
                    "base_title": "Paused Audit Movie",
                    "year": 2025,
                    "media_type": "movie",
                    "progress": 35.0,
                    "download_speed": 0,
                    "download_speed_human": "0 B/s",
                    "has_live_speed": False,
                    "eta": 3900,
                    "eta_human": "1h 5m",
                    "state": "paused",
                    "stuck": False,
                },
                {
                    "hash": "hash-unmatched-paused",
                    "name": "Unmatched Paused Movie (2024)",
                    "title": "Unmatched Paused Movie (2024)",
                    "base_title": "Unmatched Paused Movie",
                    "year": 2024,
                    "media_type": "movie",
                    "progress": 20.0,
                    "download_speed": 0,
                    "download_speed_human": "0 B/s",
                    "has_live_speed": False,
                    "eta": 600,
                    "eta_human": "10m",
                    "state": "paused",
                    "stuck": False,
                },
                {
                    "hash": "hash-live-idle-audit",
                    "name": "Live Idle Audit Movie (2025)",
                    "title": "Live Idle Audit Movie (2025)",
                    "base_title": "Live Idle Audit Movie",
                    "year": 2025,
                    "media_type": "movie",
                    "progress": 0.0,
                    "download_speed": 0,
                    "download_speed_human": "0 B/s",
                    "has_live_speed": True,
                    "eta": None,
                    "eta_human": None,
                    "state": "downloading",
                    "stuck": False,
                },
                {
                    "hash": "hash-unmatched-live-idle",
                    "name": "Unmatched Live Idle Movie (2025)",
                    "title": "Unmatched Live Idle Movie (2025)",
                    "base_title": "Unmatched Live Idle Movie",
                    "year": 2025,
                    "media_type": "movie",
                    "progress": 0.0,
                    "download_speed": 0,
                    "download_speed_human": "0 B/s",
                    "has_live_speed": True,
                    "eta": None,
                    "eta_human": None,
                    "state": "downloading",
                    "stuck": False,
                },
            ],
        }

    async def empty_watchlist(_token, *, limit=50):
        return []

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    for scope in ("full", "live"):
        resp = client.get(f"/api/requests/me?scope={scope}")
        assert resp.status_code == 200
        by_title = {item["title"]: item for item in resp.json()["requests"]}

        assert by_title["Queued Audit Movie"]["status"] == "queued"
        assert by_title["Queued Audit Movie"]["eta"] == "15m 30s"
        assert by_title["Queued Audit Movie"]["download_speed"] is None
        assert by_title["Queued Audit Movie"]["has_live_speed"] is False

        assert by_title["Paused Audit Movie"]["status"] == "queued"
        assert by_title["Paused Audit Movie"]["eta"] == "1h 5m"
        assert by_title["Paused Audit Movie"]["download_speed"] is None
        assert by_title["Paused Audit Movie"]["has_live_speed"] is False

        assert by_title["Unmatched Paused Movie (2024)"]["status"] == "queued"
        assert by_title["Unmatched Paused Movie (2024)"]["eta"] == "10m"
        assert by_title["Unmatched Paused Movie (2024)"]["download_speed"] is None
        assert by_title["Unmatched Paused Movie (2024)"]["has_live_speed"] is False

        assert by_title["Live Idle Audit Movie"]["status"] == "downloading"
        assert by_title["Live Idle Audit Movie"]["download_speed"] == "0 B/s"
        assert by_title["Live Idle Audit Movie"]["has_live_speed"] is True

        assert by_title["Unmatched Live Idle Movie (2025)"]["status"] == "downloading"
        assert by_title["Unmatched Live Idle Movie (2025)"]["download_speed"] == "0 B/s"
        assert by_title["Unmatched Live Idle Movie (2025)"]["has_live_speed"] is True


def test_cancel_dl_hash_radarr_removes_watchlist_and_prevents_reappearance(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Cancelling a Radarr-backed dl-<hash> card populates rating_key on /me, removes the
    matching Plex Watchlist item, and prevents a queued wl- card from reappearing on refresh."""
    from app.integrations.downloads import get_filtered_download_telemetry

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    queue_records = [
        {
            "id": 701,
            "downloadId": "abc123hash",
            "title": "Dune.Part.Two.2024.2160p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 400,
            "movie": {"id": 12, "title": "Dune: Part Two", "year": 2024, "tags": [10]},
        }
    ]
    watchlist_state = [
        {
            "rating_key": "rk-dune-2",
            "title": "Dune: Part Two",
            "year": 2024,
            "media_type": "movie",
        }
    ]
    removed_watchlist_calls: list[tuple[str, str]] = []

    async def fake_radarr_queue():
        return list(queue_records)

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        queue_records[:] = [r for r in queue_records if r["id"] != queue_id]
        return True

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        return list(watchlist_state)

    async def fake_remove_from_watchlist(rating_key: str, token: str):
        removed_watchlist_calls.append((rating_key, token))
        watchlist_state[:] = [w for w in watchlist_state if w["rating_key"] != rating_key]
        return True

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_before = client.get("/api/requests/me")
    assert me_before.status_code == 200
    rows_before = me_before.json()["requests"]
    assert len(rows_before) == 1
    assert rows_before[0]["id"] == "dl-abc123hash"
    assert rows_before[0]["rating_key"] == "rk-dune-2"

    cancel_resp = client.post("/api/requests/dl-abc123hash/cancel")
    assert cancel_resp.status_code == 200
    body = cancel_resp.json()
    assert body["ok"] is True
    assert body["status"] == "cancelled"
    assert body["partial_failure"] is False
    assert body["message_key"] == "requests.cancelSuccess"
    assert removed_watchlist_calls == [("rk-dune-2", "user-token-abc")]

    me_after = client.get("/api/requests/me")
    assert me_after.status_code == 200
    assert me_after.json()["requests"] == []


@pytest.mark.parametrize("backend_kind", ["sonarr", "qbittorrent"])
def test_cancel_dl_hash_sonarr_and_qbittorrent_remove_watchlist(
    client: TestClient, linked_viewer: User, monkeypatch, backend_kind: str
):
    """Cancelling a Sonarr-backed or direct qBittorrent-backed dl-<hash> card removes the
    matching Plex Watchlist entry."""
    removed_watchlist_keys: list[str] = []
    watchlist_state = [
        {
            "rating_key": "rk-sev-show",
            "title": "Severance",
            "year": 2022,
            "media_type": "show",
        }
    ]

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        return list(watchlist_state)

    async def fake_remove_from_watchlist(rating_key: str, _token: str):
        removed_watchlist_keys.append(rating_key)
        watchlist_state[:] = [w for w in watchlist_state if w["rating_key"] != rating_key]
        return True

    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)
    monkeypatch.setattr(radarr, "base_url", None)

    if backend_kind == "sonarr":
        monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
        monkeypatch.setattr(sonarr, "api_key", "test-key")
        monkeypatch.setattr(qbittorrent, "base_url", None)

        async def fake_sonarr_queue():
            return [
                {
                    "id": 801,
                    "downloadId": "sevhash999",
                    "title": "Severance.S02E01.1080p",
                    "series": {"id": 9, "title": "Severance", "tags": [15]},
                }
            ]

        async def fake_sonarr_tags(username: str):
            return {15} if username == linked_viewer.username.lower() else set()

        async def fake_sonarr_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
            return queue_id == 801

        monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
        monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
        monkeypatch.setattr(sonarr, "delete_queue_item", fake_sonarr_delete)
    else:
        monkeypatch.setattr(sonarr, "base_url", None)
        monkeypatch.setattr(qbittorrent, "base_url", "http://qbittorrent-test:8080")

        async def fake_dl_telemetry(_user):
            return {
                "available": True,
                "downloads": [
                    {
                        "hash": "sevhash999",
                        "name": "Severance - S02E01",
                        "clean_title": "Severance - S02E01",
                        "base_title": "Severance",
                        "media_type": "show",
                    }
                ],
            }

        async def fake_qb_delete(torrent_hash: str, delete_files: bool = True):
            return torrent_hash == "sevhash999" and delete_files

        monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl_telemetry)
        monkeypatch.setattr(qbittorrent, "delete_torrent", fake_qb_delete)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp = client.post("/api/requests/dl-sevhash999/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert body["message_key"] == "requests.cancelSuccess"
    assert removed_watchlist_keys == ["rk-sev-show"]


def test_cancel_dl_synth_removes_watchlist_and_prevents_reappearance(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """Cancelling a dl-synth-* card populates rating_key on /me, deletes the Arr queue record,
    removes the matching Plex Watchlist item, and prevents a queued wl- card on follow-up /me."""
    from app.integrations.downloads import get_filtered_download_telemetry

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    queue_records = [
        {
            "id": 711,
            "downloadId": "",
            "title": "Arrival.2016.2160p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 500,
            "movie": {"id": 22, "title": "Arrival", "year": 2016, "tags": [10]},
        }
    ]
    watchlist_state = [
        {
            "rating_key": "rk-arrival-2016",
            "title": "Arrival",
            "year": 2016,
            "media_type": "movie",
        }
    ]
    removed_watchlist_calls: list[tuple[str, str]] = []

    async def fake_radarr_queue():
        return list(queue_records)

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        queue_records[:] = [r for r in queue_records if r["id"] != queue_id]
        return True

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        return list(watchlist_state)

    async def fake_remove_from_watchlist(rating_key: str, token: str):
        removed_watchlist_calls.append((rating_key, token))
        watchlist_state[:] = [w for w in watchlist_state if w["rating_key"] != rating_key]
        return True

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    me_before = client.get("/api/requests/me")
    assert me_before.status_code == 200
    rows_before = me_before.json()["requests"]
    assert len(rows_before) == 1
    synth_id = rows_before[0]["id"]
    assert synth_id.startswith("dl-synth-")
    assert rows_before[0]["rating_key"] == "rk-arrival-2016"

    cancel_resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert cancel_resp.status_code == 200
    body = cancel_resp.json()
    assert body["ok"] is True
    assert body["partial_failure"] is False
    assert body["message_key"] == "requests.cancelSuccess"
    assert removed_watchlist_calls == [("rk-arrival-2016", "user-token-abc")]

    me_after = client.get("/api/requests/me")
    assert me_after.status_code == 200
    assert me_after.json()["requests"] == []


def test_cancel_dl_and_dl_synth_watchlist_media_type_collision_safety(
    client: TestClient, linked_viewer: User, monkeypatch
):
    """When a user has both a movie and a show with the same title on Plex Watchlist,
    Loop 2 rating_key resolution and dl-/dl-synth- cancellation only match the same media_type."""
    from app.integrations.downloads import get_filtered_download_telemetry

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")
    monkeypatch.setattr(qbittorrent, "base_url", None)

    # Put the show FIRST in watchlist order to verify _WatchlistIndex doesn't shadow the movie.
    watchlist_state = [
        {"rating_key": "rk-fargo-show", "title": "Fargo", "year": 2014, "media_type": "show"},
        {"rating_key": "rk-fargo-movie", "title": "Fargo", "year": 1996, "media_type": "movie"},
    ]
    radarr_queue = [
        {
            "id": 721,
            "downloadId": "fargomoviehash",
            "title": "Fargo.1996.1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 300,
            "movie": {"id": 31, "title": "Fargo", "year": 1996, "tags": [10]},
        }
    ]
    sonarr_queue: list[dict] = []
    removed_keys: list[str] = []

    async def fake_radarr_queue():
        return list(radarr_queue)

    async def fake_sonarr_queue():
        return list(sonarr_queue)

    async def fake_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_radarr_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        radarr_queue[:] = [r for r in radarr_queue if r["id"] != queue_id]
        return True

    async def fake_sonarr_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        sonarr_queue[:] = [r for r in sonarr_queue if r["id"] != queue_id]
        return True

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        return list(watchlist_state)

    async def fake_remove_from_watchlist(rating_key: str, _token: str):
        removed_keys.append(rating_key)
        watchlist_state[:] = [w for w in watchlist_state if w["rating_key"] != rating_key]
        return True

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_radarr_delete)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_sonarr_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    # 1. Movie dl-<hash> card gets the movie rating_key and removes only rk-fargo-movie.
    me_movie = client.get("/api/requests/me")
    assert me_movie.status_code == 200
    movie_row = next(r for r in me_movie.json()["requests"] if r["id"] == "dl-fargomoviehash")
    assert movie_row["rating_key"] == "rk-fargo-movie"

    resp_movie = client.post("/api/requests/dl-fargomoviehash/cancel")
    assert resp_movie.status_code == 200
    assert removed_keys == ["rk-fargo-movie"]
    assert [w["rating_key"] for w in watchlist_state] == ["rk-fargo-show"]

    # 2. Now put both back and test a hashless Sonarr show (dl-synth-*) removes only rk-fargo-show.
    watchlist_state[:] = [
        {"rating_key": "rk-fargo-movie", "title": "Fargo", "year": 1996, "media_type": "movie"},
        {"rating_key": "rk-fargo-show", "title": "Fargo", "year": 2014, "media_type": "show"},
    ]
    sonarr_queue.append(
        {
            "id": 722,
            "downloadId": "",
            "title": "Fargo.S01E01.1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 400,
            "series": {"id": 32, "title": "Fargo", "year": 2014, "tags": [10]},
            "episode": {"seasonNumber": 1, "episodeNumber": 1},
        }
    )
    removed_keys.clear()

    me_show = client.get("/api/requests/me")
    assert me_show.status_code == 200
    show_row = next(r for r in me_show.json()["requests"] if str(r["id"]).startswith("dl-synth-"))
    assert show_row["rating_key"] == "rk-fargo-show"

    resp_show = client.post(f"/api/requests/{show_row['id']}/cancel")
    assert resp_show.status_code == 200
    assert removed_keys == ["rk-fargo-show"]
    assert [w["rating_key"] for w in watchlist_state] == ["rk-fargo-movie"]


@pytest.mark.parametrize("branch", ["dl-", "dl-synth-"])
@pytest.mark.parametrize("fail_stage", ["remove", "lookup"])
@pytest.mark.parametrize("error_kind", ["integration", "maintenance"])
def test_cancel_dl_and_dl_synth_watchlist_partial_failure_and_maintenance(
    client: TestClient,
    linked_viewer: User,
    monkeypatch,
    branch: str,
    fail_stage: str,
    error_kind: str,
):
    """When Plex Watchlist lookup or removal fails or enters maintenance after active download
    deletion, both dl- and dl-synth- return HTTP 200 with partial_failure or maintenance_services."""
    from app.integrations.downloads import get_filtered_download_telemetry

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    dl_id = "hash-partial-1" if branch == "dl-" else ""
    record = {
        "id": 731,
        "downloadId": dl_id,
        "title": "Oppenheimer.2023.2160p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 400,
        "movie": {"id": 44, "title": "Oppenheimer", "year": 2023, "tags": [10]},
    }
    deleted_ids: list[int] = []

    async def fake_radarr_queue():
        return [record]

    async def fake_radarr_tags(username: str):
        return {10} if username == linked_viewer.username.lower() else set()

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        deleted_ids.append(queue_id)
        return True

    def make_exc() -> Exception:
        if error_kind == "maintenance":
            return ServiceMaintenanceError("plex-discover")
        return IntegrationError("plex-discover", "upstream 502", status_code=502)

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        if fail_stage == "lookup":
            raise make_exc()
        return [
            {
                "rating_key": "rk-oppenheimer",
                "title": "Oppenheimer",
                "year": 2023,
                "media_type": "movie",
            }
        ]

    async def fake_remove_from_watchlist(_rk: str, _token: str):
        if fail_stage == "remove":
            raise make_exc()
        return True

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    if branch == "dl-":
        target_id = "dl-hash-partial-1"
    else:
        # Temporarily return empty watchlist during /me so /me succeeds even when lookup fails.
        async def empty_wl(_token: str, *, limit: int = 50):
            return []

        monkeypatch.setattr(plex_discover, "get_watchlist", empty_wl)
        me_resp = client.get("/api/requests/me")
        assert me_resp.status_code == 200
        target_id = me_resp.json()["requests"][0]["id"]
        assert target_id.startswith("dl-synth-")
        monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)

    resp = client.post(f"/api/requests/{target_id}/cancel")
    assert resp.status_code == 200
    assert deleted_ids == [731]

    body = resp.json()
    assert body["ok"] is True
    assert body["id"] == target_id
    assert body["status"] == "cancelled"
    if error_kind == "integration":
        assert body["partial_failure"] is True
        assert body["failed_services"] == ["plex_watchlist"]
        assert body["message_key"] == "requests.cancelPartialWarning"
    else:
        assert body["partial_failure"] is False
        assert body["warning"] is None
        assert body["maintenance_services"] == ["plex_watchlist"]
        assert "failed_services" not in body
        assert body["message_key"] == "requests.cancelMaintenanceNote"


@pytest.mark.parametrize("branch", ["dl-", "dl-synth-"])
def test_cancel_dl_and_dl_synth_admin_ownership_scoping(
    client: TestClient, owner: User, db: Session, monkeypatch, branch: str
):
    """Admin cancelling another user's download must NOT mutate the admin's own Plex Watchlist,
    whereas admin cancelling their own tagged download DOES remove the item from their watchlist."""
    from app.integrations.downloads import get_filtered_download_telemetry

    owner.plex_token_encrypted = encrypt_token("owner-plex-token")
    db.add(owner)
    db.commit()
    db.refresh(owner)

    monkeypatch.setattr(
        "app.routers.requests.get_filtered_download_telemetry",
        get_filtered_download_telemetry,
    )
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    admin_tag_id = 10
    other_user_tag_id = 20

    current_record: dict = {
        "id": 741,
        "downloadId": "otheruserhash" if branch == "dl-" else "",
        "title": "Interstellar.2014.2160p",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 400,
        "movie": {"id": 55, "title": "Interstellar", "year": 2014, "tags": [other_user_tag_id]},
    }
    deleted_ids: list[int] = []
    removed_watchlist_calls: list[tuple[str, str]] = []

    async def fake_radarr_queue():
        return [current_record]

    async def fake_radarr_tags(username: str):
        return {admin_tag_id} if username == owner.username.lower() else {other_user_tag_id}

    async def fake_delete(queue_id: int, remove_from_client: bool = True, blocklist: bool = False):
        deleted_ids.append(queue_id)
        return True

    async def fake_get_watchlist(_token: str, *, limit: int = 50):
        return [
            {
                "rating_key": "rk-admin-interstellar",
                "title": "Interstellar",
                "year": 2014,
                "media_type": "movie",
            }
        ]

    async def fake_remove_from_watchlist(rating_key: str, token: str):
        removed_watchlist_calls.append((rating_key, token))
        return True

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "delete_queue_item", fake_delete)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_from_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))

    if branch == "dl-":
        target_id = "dl-otheruserhash"
    else:
        me_resp = client.get("/api/requests/me")
        assert me_resp.status_code == 200
        target_id = me_resp.json()["requests"][0]["id"]
        assert target_id.startswith("dl-synth-")

    # 1. Admin cancels ANOTHER user's download -> download deleted, admin watchlist untouched.
    resp_other = client.post(f"/api/requests/{target_id}/cancel")
    assert resp_other.status_code == 200
    assert resp_other.json()["ok"] is True
    assert deleted_ids == [741]
    assert removed_watchlist_calls == []

    # 2. Admin cancels THEIR OWN tagged download -> download deleted AND admin watchlist cleaned.
    deleted_ids.clear()
    current_record["movie"]["tags"] = [admin_tag_id]
    resp_own = client.post(f"/api/requests/{target_id}/cancel")
    assert resp_own.status_code == 200
    assert resp_own.json()["ok"] is True
    assert deleted_ids == [741]
    assert removed_watchlist_calls == [("rk-admin-interstellar", "owner-plex-token")]


def test_cancel_dl_request_sonarr_forbidden_and_multi_record_deletion(
    client: TestClient, linked_viewer: User, other_user: User, db: Session, monkeypatch
):
    """Sonarr dl-<hash> enforces 403 cancel_forbidden for non-owners and deletes all matching records for the owner."""
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")

    async def fake_sonarr_queue():
        return [
            {
                "id": 201,
                "downloadId": "SONARRHASH1",
                "title": "Severance S02E01",
                "series": {"id": 10, "title": "Severance", "tags": [77]},
            },
            {
                "id": 202,
                "downloadId": "sonarrhash1",
                "title": "Severance S02E02",
                "series": {"id": 10, "title": "Severance", "tags": [77]},
            },
        ]

    async def fake_sonarr_tags(username: str):
        return {77} if username == linked_viewer.username.lower() else {88}

    deleted_queue_ids: list[int] = []

    async def fake_delete_queue_item(client_arg, queue_id, record):
        assert client_arg is sonarr
        deleted_queue_ids.append(queue_id)
        return True

    async def empty_watchlist(_token: str, *, limit: int = 50):
        return []

    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr("app.routers.requests._delete_arr_queue_item", fake_delete_queue_item)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-s2",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    # Non-owner gets 403 cancel_forbidden and nothing is deleted
    client.cookies.set(COOKIE_NAME, issue_session(other_user.id))
    resp_forbidden = client.post("/api/requests/dl-sonarrhash1/cancel")
    assert resp_forbidden.status_code == 403
    assert resp_forbidden.json()["error_code"] == "cancel_forbidden"
    assert deleted_queue_ids == []

    # Owner deletes all queue records sharing the downloadId and cancels matching audit
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    resp_ok = client.post("/api/requests/dl-sonarrhash1/cancel")
    assert resp_ok.status_code == 200
    assert resp_ok.json()["ok"] is True
    assert deleted_queue_ids == [201, 202]

    db.refresh(audit)
    assert audit.result == "cancelled"


def test_cancel_dl_request_radarr_error_falls_back_to_sonarr(
    client: TestClient, linked_viewer: User, monkeypatch, caplog
):
    """When Radarr queue lookup fails, dl-<hash> still cancels a matching Sonarr record and logs a warning."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")

    async def failing_radarr_queue():
        raise RuntimeError("radarr offline")

    async def fake_tags(_username: str):
        return {15}

    async def fake_sonarr_queue():
        return [
            {
                "id": 401,
                "downloadId": "fallback-hash",
                "title": "Andor",
                "series": {"id": 9, "title": "Andor", "tags": [15]},
            }
        ]

    deleted_queue_ids: list[int] = []

    async def fake_delete_queue_item(client_arg, queue_id, record):
        assert client_arg is sonarr
        deleted_queue_ids.append(queue_id)
        return True

    async def empty_watchlist(_token: str, *, limit: int = 50):
        return []

    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(radarr, "get_queue", failing_radarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr("app.routers.requests._delete_arr_queue_item", fake_delete_queue_item)
    monkeypatch.setattr(plex_discover, "get_watchlist", empty_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp = client.post("/api/requests/dl-fallback-hash/cancel")

    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert deleted_queue_ids == [401]
    assert any(
        "Failed to cancel Radarr queue item for hash fallback-hash: radarr offline" in rec.message
        for rec in caplog.records
    )


def test_cancel_audit_logs_warnings_when_queue_scan_and_item_delete_fail(
    client: TestClient, linked_viewer: User, db: Session, stub_plex_discover, monkeypatch, caplog
):
    """Queue inspection and per-item deletion failures log warnings without aborting cancellations."""
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "test-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "test-key")

    async def failing_radarr_queue():
        raise RuntimeError("radarr scan error")

    async def fake_tags(_username: str):
        return {22}

    async def fake_sonarr_queue():
        return [
            {"id": 601, "series": {"title": "Fallout", "tags": [22]}},
            {"id": 602, "series": {"title": "Fallout", "tags": [22]}},
        ]

    deleted_queue_ids: list[int] = []

    async def partially_failing_delete(client_arg, queue_id, record):
        assert client_arg is sonarr
        if queue_id == 601:
            raise RuntimeError("sonarr delete error")
        deleted_queue_ids.append(queue_id)
        return True

    async def not_complete(**_kwargs):
        return False

    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(radarr, "get_queue", failing_radarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr("app.routers.requests._delete_arr_queue_item", partially_failing_delete)
    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", not_complete)

    movie_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="movie",
        title="Arrival",
        external_id="rk-arrival",
        backend="pulsarr",
        result="submitted",
    )
    show_audit = RequestAudit(
        user_id=linked_viewer.id,
        media_type="show",
        title="Fallout",
        external_id="rk-fallout",
        backend="pulsarr",
        result="submitted",
    )
    db.add(movie_audit)
    db.add(show_audit)
    db.commit()
    db.refresh(movie_audit)
    db.refresh(show_audit)

    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))
    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        resp_movie = client.post(f"/api/requests/{movie_audit.id}/cancel")
        resp_show = client.post(f"/api/requests/{show_audit.id}/cancel")

    assert resp_movie.status_code == 200
    assert resp_movie.json()["ok"] is True
    assert resp_show.status_code == 200
    assert resp_show.json()["ok"] is True
    assert deleted_queue_ids == [602]

    db.refresh(movie_audit)
    db.refresh(show_audit)
    assert movie_audit.result == "cancelled"
    assert show_audit.result == "cancelled"
    assert any("Could not inspect Radarr queue: radarr scan error" in rec.message for rec in caplog.records)
    assert any("sonarr delete error" in rec.message for rec in caplog.records)





