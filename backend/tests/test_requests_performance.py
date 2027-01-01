"""Benchmark and regression tests for GET /api/requests/me and download telemetry performance.

Verifies:
1. Parallel upstream fan-out in `get_filtered_download_telemetry` (qBittorrent + Radarr + Sonarr)
   with preserved IntegrationError fallback.
2. Collapsed 2-stage upstream waterfall in `GET /api/requests/me` with simulated 100 ms delays
   (concurrent upstream gather + single bounded Plex pass including `unmatched_dls`).
3. Serialized `session` access when resolving missing `user.pulsarr_user_id` inside the
   concurrent batch and persisting afterward.
4. Batched DB commit: marking 20 newly completed `RequestAudit` rows calls `session.commit()`
   exactly once.
5. Bounded Plex concurrency: resolving `plex_url` for 50 completed items never exceeds 6
   concurrent `plex.search` calls and resolves all 50 items.
6. Optional `limit` query parameter on `GET /api/requests/me`.
7. Idempotent `init_db` index migration and SQLite `EXPLAIN QUERY PLAN` using the
   `(user_id, created_at)` index on `request_audit`.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlmodel import Session, select

from app import db as db_mod
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, User
from app.routers import requests as requests_router
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture
def perf_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-perf-user",
        plex_user_id="9001",
        username="perfuser",
        locale="en",
        pulsarr_user_id="pul-9001",
        plex_token_encrypted=encrypt_token("perf-plex-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.mark.asyncio
async def test_download_telemetry_parallelizes_qb_and_arr(perf_user: User, monkeypatch):
    """qBittorrent transfer info, Radarr, and Sonarr execute concurrently; the full torrent
    list is fetched only once authorized queue records exist (one extra stage)."""
    delay = 0.10

    async def slow_torrents(*_args, **_kwargs):
        await asyncio.sleep(delay)
        return [
            {
                "hash": "abc123",
                "name": "Inception.2010.1080p",
                "state": "downloading",
                "progress": 50.0,
                "dlspeed": 1024,
                "upspeed": 0,
                "eta": 60,
                "size": 1000,
                "downloaded": 500,
            }
        ]

    async def slow_transfer():
        await asyncio.sleep(delay)
        return {"connection_status": "connected", "dl_info_speed": 1024, "up_info_speed": 0}

    async def slow_radarr_queue():
        await asyncio.sleep(delay)
        return [
            {
                "id": 1,
                "title": "Inception.2010.1080p",
                "downloadId": "abc123",
                "status": "downloading",
                "movie": {"title": "Inception", "year": 2010, "tags": [7]},
            }
        ]

    async def slow_radarr_tags(_username: str):
        await asyncio.sleep(delay)
        return {7}

    async def slow_sonarr_queue():
        await asyncio.sleep(delay)
        return []

    async def slow_sonarr_tags(_username: str):
        await asyncio.sleep(delay)
        return set()

    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", slow_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", slow_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", slow_transfer)
    monkeypatch.setattr(radarr, "get_queue", slow_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", slow_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", slow_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", slow_sonarr_tags)

    t0 = time.perf_counter()
    telemetry = await get_filtered_download_telemetry(perf_user)
    elapsed = time.perf_counter() - t0

    assert telemetry["available"] is True
    assert telemetry["connection_status"] == "connected"
    assert len(telemetry["downloads"]) == 1
    # Fully serial execution would take >= 400 ms. Stage 1 (transfer info + both *arr
    # units in parallel) and stage 2 (deferred torrent list) should take ~200 ms.
    assert elapsed < 0.30, f"Expected two parallel stages (~200ms), took {elapsed * 1000:.1f}ms"


@pytest.mark.asyncio
async def test_download_telemetry_preserves_qb_integration_error_fallback(
    perf_user: User, monkeypatch
):
    """When qBittorrent raises IntegrationError, *arr queues still return degraded telemetry."""
    async def failing_torrents(*_args, **_kwargs):
        raise IntegrationError("qbittorrent", "qBittorrent timed out")

    async def ok_transfer():
        return {"connection_status": "connected"}

    async def ok_radarr_queue():
        return [
            {
                "id": 1,
                "title": "Dune.2021.1080p",
                "downloadId": "deadbeef",
                "status": "downloading",
                "movie": {"title": "Dune", "year": 2021, "tags": [7]},
            }
        ]

    async def ok_radarr_tags(_username: str):
        return {7}

    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", failing_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", failing_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", ok_transfer)
    monkeypatch.setattr(radarr, "get_queue", ok_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", ok_radarr_tags)

    telemetry = await get_filtered_download_telemetry(perf_user)
    assert telemetry["available"] is True
    assert "qbittorrent" in telemetry.get("degraded", {})
    assert len(telemetry["downloads"]) == 1


@pytest.mark.asyncio
async def test_get_my_requests_two_stage_latency_and_unmatched_dls_warming(
    perf_user: User, db: Session, monkeypatch
):
    """Simulated 100 ms upstream delays collapse from 5 serial stages to 2 stages,
    and unmatched_dls titles are warmed in warm_plex_lookups so inline checks hit cache.
    """
    delay = 0.10
    requests_router.build_availability_index.cache_clear()

    # Seed one audit record not in *arr so Stage 2 Plex warming runs
    audit = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Audit Mystery Film",
        external_id="rk-audit-1",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()

    # Track cached Plex searches so warmed titles return immediately on inline check
    plex_cache: dict[str, list[dict]] = {}
    plex_network_calls: list[str] = []

    async def fake_plex_search(title: str, limit: int = 5):
        if title in plex_cache:
            return plex_cache[title]
        plex_network_calls.append(title)
        await asyncio.sleep(delay)
        res: list[dict] = []
        plex_cache[title] = res
        return res

    async def slow_torrents(*_args, **_kwargs):
        await asyncio.sleep(delay)
        return [
            {
                "hash": "unmatched-hash-1",
                "name": "Unmatched.Active.Movie.2024.1080p",
                "state": "downloading",
                "progress": 42.0,
                "dlspeed": 2048,
                "upspeed": 0,
                "eta": 120,
                "size": 2000,
                "downloaded": 840,
            }
        ]

    async def slow_transfer():
        await asyncio.sleep(delay)
        return {"connection_status": "connected", "dl_info_speed": 2048, "up_info_speed": 0}

    async def slow_radarr_queue():
        await asyncio.sleep(delay)
        return [
            {
                "id": 99,
                "title": "Unmatched.Active.Movie.2024.1080p",
                "downloadId": "unmatched-hash-1",
                "status": "downloading",
                "movie": {"title": "Unmatched Active Movie", "year": 2024, "tags": [11]},
            }
        ]

    async def slow_radarr_tags(_username: str):
        await asyncio.sleep(delay)
        return {11}

    async def slow_sonarr_queue():
        await asyncio.sleep(delay)
        return []

    async def slow_sonarr_tags(_username: str):
        await asyncio.sleep(delay)
        return set()

    async def slow_radarr_movies():
        await asyncio.sleep(delay)
        return []

    async def slow_sonarr_series():
        await asyncio.sleep(delay)
        return []

    async def slow_watchlist(_token: str):
        await asyncio.sleep(delay)
        return [
            {
                "rating_key": "rk-wl-1",
                "title": "Watchlist Film",
                "media_type": "movie",
                "year": 2025,
            }
        ]

    async def slow_quota(_pid: str):
        await asyncio.sleep(delay)
        return {
            "movie": {"used": 1, "limit": 5, "exceeded": False},
            "show": {"used": 0, "limit": 5, "exceeded": False},
            "any_exceeded": False,
            "pending_items": [],
        }

    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    monkeypatch.setattr(qbittorrent, "get_torrents_summary", slow_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", slow_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", slow_transfer)
    monkeypatch.setattr(radarr, "get_queue", slow_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", slow_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", slow_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", slow_sonarr_tags)
    monkeypatch.setattr(radarr, "get_library_movies", slow_radarr_movies)
    monkeypatch.setattr(sonarr, "get_library_series", slow_sonarr_series)
    monkeypatch.setattr(plex_discover, "get_watchlist", slow_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", slow_quota)
    monkeypatch.setattr(plex, "search", fake_plex_search)

    t0 = time.perf_counter()
    payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    elapsed = time.perf_counter() - t0

    titles = {item["title"] for item in payload["requests"]}
    assert "Audit Mystery Film" in titles
    assert "Watchlist Film" in titles
    assert any("Unmatched" in t for t in titles)
    assert payload["quota"]["movie"]["used"] == 1

    # Stage 1 (all upstream fetches in parallel: ~100ms) + Stage 2 (bounded Plex warm: ~100ms)
    # 5 serial stages would take >= 500ms; 2 stages should finish well under 350ms.
    assert elapsed < 0.35, (
        f"Expected 2-stage latency (~200ms), took {elapsed * 1000:.1f}ms "
        f"(plex network calls: {plex_network_calls})"
    )
    # Every unindexed title (including unmatched_dls) should be hit only once via warm_plex_lookups
    assert len(plex_network_calls) == len(set(plex_network_calls))
    assert any("Unmatched" in t for t in plex_network_calls)


@pytest.mark.asyncio
async def test_missing_pulsarr_user_id_resolved_concurrently_and_persisted(
    db: Session, monkeypatch
):
    """When user.pulsarr_user_id is absent, pulsarr.find_user runs inside the concurrent batch
    and user.pulsarr_user_id is persisted to DB after gather completes.
    """
    requests_router.build_availability_index.cache_clear()
    user = User(
        plex_uuid="uuid-missing-pid",
        plex_user_id="9002",
        username="nopiduser",
        locale="en",
        pulsarr_user_id=None,
        plex_token_encrypted=encrypt_token("nopid-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    delay = 0.08
    find_user_called = False

    async def slow_find_user(username: str, plex_uuid: str | None = None):
        nonlocal find_user_called
        find_user_called = True
        await asyncio.sleep(delay)
        return {"id": "pul-discovered-77"}

    async def slow_quota(pid: str):
        assert pid == "pul-discovered-77"
        await asyncio.sleep(delay)
        return {"movie": {"used": 2, "limit": 10, "exceeded": False}}

    async def slow_watchlist(_token: str):
        await asyncio.sleep(delay * 2)
        return []

    async def fake_dl(_user):
        await asyncio.sleep(delay * 2)
        return {"available": True, "downloads": []}

    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(pulsarr, "find_user", slow_find_user)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", slow_quota)
    monkeypatch.setattr(plex_discover, "get_watchlist", slow_watchlist)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)

    t0 = time.perf_counter()
    payload = await requests_router.get_my_requests(limit=50, offset=0, user=user)
    elapsed = time.perf_counter() - t0

    assert find_user_called is True
    assert payload["quota"]["movie"]["used"] == 2
    db.refresh(user)
    assert user.pulsarr_user_id == "pul-discovered-77"
    # find_user (80ms) + quota (80ms) = 160ms ran concurrently with watchlist/dl (160ms)
    # Serial would be >= 320ms.
    assert elapsed < 0.28, f"Expected concurrent Pulsarr discovery, took {elapsed * 1000:.1f}ms"


@pytest.mark.asyncio
async def test_marking_20_completed_audits_commits_once(
    perf_user: User, db: Session, monkeypatch
):
    """Marking 20 RequestAudit rows as completed must execute exactly 1 session.commit()."""
    requests_router.build_availability_index.cache_clear()

    movies_in_radarr = []
    for i in range(20):
        title = f"Completed Movie {i:02d}"
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=title,
                external_id=f"rk-batch-{i}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
            )
        )
        movies_in_radarr.append(
            {
                "id": 1000 + i,
                "title": title,
                "year": 2024,
                "tmdbId": 50000 + i,
                "hasFile": True,
                "monitored": True,
            }
        )
    db.commit()

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_radarr_movies():
        return movies_in_radarr

    async def fake_radarr_queue():
        return []

    async def fake_radarr_tags(_username: str):
        return set()

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    commit_count = 0
    real_commit = Session.commit

    def counting_commit(self):
        nonlocal commit_count
        commit_count += 1
        return real_commit(self)

    monkeypatch.setattr(Session, "commit", counting_commit)

    payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)

    assert len(payload["requests"]) == 20
    assert all(r["status"] == "completed" for r in payload["requests"])
    assert commit_count == 1, f"Expected exactly 1 commit for 20 completed rows, got {commit_count}"

    db.expire_all()
    persisted = db.exec(
        select(RequestAudit).where(RequestAudit.user_id == perf_user.id)
    ).all()
    assert len(persisted) == 20
    assert all(a.result == "completed" for a in persisted)


@pytest.mark.asyncio
async def test_50_completed_items_bound_plex_search_concurrency_to_6(
    perf_user: User, db: Session, monkeypatch
):
    """Resolving plex_url for 50 completed items never exceeds 6 concurrent plex.search calls
    and resolves plex_url for all 50 items (not capped at 25).
    """
    requests_router.build_availability_index.cache_clear()

    movies_in_radarr = []
    for i in range(50):
        title = f"Library Film {i:02d}"
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=title,
                external_id=f"rk-plex-{i}",
                backend="pulsarr",
                result="completed",
                detail=json.dumps({"year": 2023}),
            )
        )
        movies_in_radarr.append(
            {
                "id": 2000 + i,
                "title": title,
                "year": 2023,
                "tmdbId": 60000 + i,
                "hasFile": True,
                "monitored": True,
            }
        )
    db.commit()

    in_flight = 0
    max_in_flight = 0
    plex_cache: dict[str, list[dict]] = {}

    async def tracked_plex_search(title: str, limit: int = 5):
        nonlocal in_flight, max_in_flight
        if title in plex_cache:
            return plex_cache[title]
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            res = [
                {
                    "title": title,
                    "year": 2023,
                    "media_type": "movie",
                    "rating_key": f"rk-{title}",
                }
            ]
            plex_cache[title] = res
            return res
        finally:
            in_flight -= 1

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_radarr_movies():
        return movies_in_radarr

    async def fake_radarr_queue():
        return []

    async def fake_radarr_tags(_username: str):
        return set()

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-test-123")
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex, "search", tracked_plex_search)

    payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)

    assert len(payload["requests"]) == 50
    assert payload["has_more"] is False
    assert all(r["plex_url"] for r in payload["requests"]), "All 50 completed items should resolve plex_url"
    assert max_in_flight <= 6, f"Expected <= 6 concurrent plex.search calls, observed {max_in_flight}"
    assert max_in_flight >= 2, "Expected concurrent Plex lookups within semaphore bound"


def test_get_my_requests_default_limit_50_and_offset_pagination(
    client: TestClient, perf_user: User, db: Session, monkeypatch
):
    """GET /api/requests/me defaults to limit=50 with offset pagination and has_more."""
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 1, 1, tzinfo=UTC)
    for i in range(60):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"History Movie {i:02d}",
                external_id=f"rk-hist-{i}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(minutes=i),
            )
        )
    db.commit()

    async def fake_dl(_user):
        return {
            "available": True,
            "downloads": [
                {
                    "hash": "abc123",
                    "name": "Active Unmatched Movie",
                    "clean_title": "Active Unmatched Movie",
                    "media_type": "movie",
                    "progress": 42.0,
                }
            ],
        }

    async def fake_watchlist(_token: str):
        return [
            {
                "rating_key": "wl-only-1",
                "title": "Watchlist Only Film",
                "year": 2025,
                "media_type": "movie",
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(perf_user.id))

    # Default page 1: 50 audit rows + 1 active download + 1 watchlist item, has_more=True
    resp_page1 = client.get("/api/requests/me")
    assert resp_page1.status_code == 200
    body1 = resp_page1.json()
    assert body1["has_more"] is True
    audit_titles_p1 = [r["title"] for r in body1["requests"] if r["audit_id"] is not None]
    assert len(audit_titles_p1) == 50
    assert audit_titles_p1[0] == "History Movie 59"
    assert audit_titles_p1[-1] == "History Movie 10"
    non_audit_ids_p1 = {r["id"] for r in body1["requests"] if r["audit_id"] is None}
    assert "dl-abc123" in non_audit_ids_p1
    assert "wl-wl-only-1" in non_audit_ids_p1

    # Page 2 (offset=50): remaining 10 historical rows only (no downloads/watchlist), has_more=False
    resp_page2 = client.get("/api/requests/me?limit=50&offset=50")
    assert resp_page2.status_code == 200
    body2 = resp_page2.json()
    assert body2["has_more"] is False
    titles_p2 = [r["title"] for r in body2["requests"]]
    assert titles_p2 == [f"History Movie {i:02d}" for i in range(9, -1, -1)]
    assert all(r["audit_id"] is not None for r in body2["requests"])

    # Small custom limit + offset
    resp_limited = client.get("/api/requests/me?limit=3&offset=2")
    assert resp_limited.status_code == 200
    body_limited = resp_limited.json()
    assert body_limited["has_more"] is True
    assert [r["title"] for r in body_limited["requests"]] == [
        "History Movie 57",
        "History Movie 56",
        "History Movie 55",
    ]

    # Out-of-range offset returns empty list and has_more=False
    resp_empty = client.get("/api/requests/me?limit=50&offset=500")
    assert resp_empty.status_code == 200
    assert resp_empty.json() == {
        "requests": [],
        "quota": None,
        "has_more": False,
        "degraded": {},
        "maintenance": [],
    }


@pytest.mark.asyncio
async def test_repeat_45s_poll_emits_zero_plex_searches_and_does_not_cache_transient_errors(
    perf_user: User, db: Session, monkeypatch
):
    """Completed items cached in _resolve_plex_url (300s TTL) emit 0 plex.search calls on
    subsequent 45s polls even after plex.search's 30s TTL expires; transient Plex errors
    are not cached so the next poll recovers.
    """
    requests_router.build_availability_index.cache_clear()
    requests_router._resolve_plex_url.cache_clear()

    movies_in_radarr = []
    for i in range(5):
        title = f"Cached Plex Film {i:02d}"
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=title,
                external_id=f"rk-cache-{i}",
                backend="pulsarr",
                result="completed",
                detail=json.dumps({"year": 2024}),
            )
        )
        movies_in_radarr.append(
            {
                "id": 3000 + i,
                "title": title,
                "year": 2024,
                "tmdbId": 70000 + i,
                "hasFile": True,
                "monitored": True,
            }
        )
    db.commit()

    search_calls: list[str] = []
    fail_once_titles = {"Cached Plex Film 04"}

    async def counting_plex_search(title: str, limit: int = 5):
        search_calls.append(title)
        if title in fail_once_titles:
            fail_once_titles.remove(title)
            raise RuntimeError("Transient Plex timeout")
        return [
            {
                "title": title,
                "year": 2024,
                "media_type": "movie",
                "rating_key": f"rk-{title}",
            }
        ]

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_radarr_movies():
        return movies_in_radarr

    async def fake_radarr_queue():
        return []

    async def fake_radarr_tags(_username: str):
        return set()

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-test-123")
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex, "search", counting_plex_search)

    # Poll 1: Film 00-03 resolve and cache in _resolve_plex_url; Film 04 fails transiently
    # in warm_plex_lookups and is NOT retried inline within the same request.
    payload1 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    by_title1 = {r["title"]: r["plex_url"] for r in payload1["requests"]}
    for i in range(4):
        assert by_title1[f"Cached Plex Film {i:02d}"] is not None
    assert by_title1["Cached Plex Film 04"] is None
    assert "plex" in payload1["degraded"]
    assert search_calls.count("Cached Plex Film 04") == 1

    # Poll 2 (45s later, plex.search 30s TTL expired, _resolve_plex_url 300s TTL still warm):
    # Film 00-03 hit _resolve_plex_url cache with 0 plex.search calls; Film 04 was not cached
    # on its transient failure and recovers on this poll.
    search_calls.clear()
    plex.search.cache_clear() if hasattr(plex.search, "cache_clear") else None
    payload2 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    by_title2 = {r["title"]: r["plex_url"] for r in payload2["requests"]}
    assert all(by_title2[f"Cached Plex Film {i:02d}"] is not None for i in range(5))
    assert set(search_calls) == {"Cached Plex Film 04"}

    # Poll 3 (45s later, all 5 cached in _resolve_plex_url): 0 plex.search calls.
    search_calls.clear()
    plex.search.cache_clear() if hasattr(plex.search, "cache_clear") else None
    payload3 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    by_title3 = {r["title"]: r["plex_url"] for r in payload3["requests"]}
    assert all(by_title3[f"Cached Plex Film {i:02d}"] is not None for i in range(5))
    assert search_calls == [], f"Expected 0 plex.search calls on repeat poll, got {search_calls}"

    # Verify transient error inside _resolve_plex_url is never cached
    requests_router._resolve_plex_url.cache_clear()
    attempts = 0

    async def flaky_search(title: str, limit: int = 5):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("Plex 503")
        return [{"title": title, "year": 2024, "media_type": "movie", "rating_key": "rk-recover"}]

    monkeypatch.setattr(plex, "search", flaky_search)
    with pytest.raises(RuntimeError, match="Plex 503"):
        await requests_router._resolve_plex_url("Outage Film", 2024, "movie")
    assert not requests_router._resolve_plex_url.cache_has("Outage Film", 2024, "movie")
    recovered_url = await requests_router._resolve_plex_url("Outage Film", 2024, "movie")
    assert recovered_url is not None and "rk-recover" in recovered_url
    assert attempts == 2


def test_watchlist_index_lookup_parity():
    """_WatchlistIndex matches rating_key, normalized title, and token-based titles identically
    to the previous linear scan.
    """
    watchlist = [
        {"rating_key": "101", "title": "The Matrix (1999)", "year": 1999, "thumb": "/t/matrix"},
        {"rating_key": "102", "title": "Dune: Part Two", "year": 2024, "thumb": "/t/dune2"},
        {"rating_key": "103", "title": "Inception", "year": 2010, "thumb": "/t/inception"},
        {"rating_key": "104", "title": "Spider-Man: Across the Spider-Verse", "year": 2023, "thumb": "/t/spidey"},
    ]
    index = requests_router._WatchlistIndex(watchlist)

    def linear_find(external_id, title):
        for wl in watchlist:
            if (external_id and str(external_id) == str(wl.get("rating_key"))) or requests_router._matches_title(
                title, wl.get("title") or ""
            ):
                return wl
        return None

    probes = [
        ("101", "Unrelated Alias"),
        (None, "The Matrix"),
        (None, "Dune Part Two"),
        (None, "Inception 2010"),
        (None, "Spider-Man Across Spider-Verse"),
        (None, "Dune"),
        ("999", "Totally Unknown Film"),
        (None, ""),
    ]
    for ext_id, title in probes:
        assert index.find(ext_id, title) == linear_find(ext_id, title), (
            f"Parity mismatch for external_id={ext_id!r}, title={title!r}"
        )

    # Media-type isolation and untyped fallback for same-title items
    mixed_watchlist = [
        {"rating_key": "201", "title": "Fargo", "year": 1996, "media_type": "movie", "thumb": "/t/fargo-movie"},
        {"rating_key": "202", "title": "Fargo", "year": 2014, "media_type": "show", "thumb": "/t/fargo-show"},
        {"rating_key": "203", "title": "Legacy Untitled", "year": 2020, "thumb": "/t/legacy"},
    ]
    mixed_index = requests_router._WatchlistIndex(mixed_watchlist)
    assert mixed_index.find(None, "Fargo", media_type="movie")["rating_key"] == "201"
    assert mixed_index.find(None, "Fargo", media_type="show")["rating_key"] == "202"
    assert mixed_index.find(None, "Fargo", media_type="series")["rating_key"] == "202"
    assert mixed_index.find(None, "Fargo", media_type="tv")["rating_key"] == "202"
    # Untyped fallback matches either direction
    assert mixed_index.find(None, "Fargo")["rating_key"] == "201"
    assert mixed_index.find(None, "Legacy Untitled", media_type="show")["rating_key"] == "203"


@pytest.mark.asyncio
async def test_get_my_requests_releases_db_session_before_upstream_awaits(
    perf_user: User, db: Session, monkeypatch
):
    """get_my_requests holds 0 active SQLite Sessions during upstream awaits and opens no
    write session when neither pulsarr_user_id nor RequestAudit rows change.
    """
    requests_router.build_availability_index.cache_clear()
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Already Done",
            external_id="rk-done-1",
            backend="pulsarr",
            result="completed",
            detail=json.dumps({"year": 2024}),
        )
    )
    db.commit()

    active_sessions = 0
    sessions_opened = 0
    observed_during_upstream: list[int] = []
    real_enter = Session.__enter__
    real_exit = Session.__exit__

    def tracked_enter(self):
        nonlocal active_sessions, sessions_opened
        active_sessions += 1
        sessions_opened += 1
        return real_enter(self)

    def tracked_exit(self, exc_type, exc, tb):
        nonlocal active_sessions
        active_sessions -= 1
        return real_exit(self, exc_type, exc, tb)

    async def fake_dl(_user):
        observed_during_upstream.append(active_sessions)
        await asyncio.sleep(0.01)
        observed_during_upstream.append(active_sessions)
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token: str):
        observed_during_upstream.append(active_sessions)
        return []

    monkeypatch.setattr(Session, "__enter__", tracked_enter)
    monkeypatch.setattr(Session, "__exit__", tracked_exit)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)

    assert len(payload["requests"]) == 1
    assert observed_during_upstream == [0, 0, 0], (
        f"Expected 0 active DB sessions during upstream awaits, saw {observed_during_upstream}"
    )
    assert sessions_opened == 1, (
        f"Expected only 1 read-only DB session when no writes occur, opened {sessions_opened}"
    )


def test_request_audit_index_migration_and_explain_query_plan(tmp_path, monkeypatch):
    """init_db creates missing indexes idempotently on existing DBs and SQLite uses the
    (user_id, created_at) index for the RequestAudit query.
    """
    db_file = tmp_path / "legacy.db"
    # Simulate an existing SQLite database created before created_at / composite indexes existed
    raw_conn = sqlite3.connect(db_file)
    raw_conn.execute(
        """
        CREATE TABLE request_audit (
            id INTEGER PRIMARY KEY,
            user_id INTEGER NOT NULL,
            media_type VARCHAR NOT NULL,
            title VARCHAR NOT NULL,
            external_id VARCHAR,
            backend VARCHAR NOT NULL,
            result VARCHAR NOT NULL,
            detail VARCHAR,
            created_at DATETIME NOT NULL
        )
        """
    )
    raw_conn.execute("CREATE INDEX ix_request_audit_user_id ON request_audit (user_id)")
    raw_conn.commit()
    raw_conn.close()

    test_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    monkeypatch.setattr(db_mod, "engine", test_engine)
    monkeypatch.setattr(settings, "data_dir", tmp_path)

    # Run init_db twice to verify idempotency
    db_mod.init_db()
    db_mod.init_db()

    with test_engine.connect() as conn:
        indexes = {
            row[1]
            for row in conn.execute(text("PRAGMA index_list('request_audit')")).fetchall()
        }
        assert "ix_request_audit_created_at" in indexes
        assert "ix_request_audit_user_id_created_at" in indexes
        assert "ix_request_audit_user_id_result_created_at" in indexes
        assert "ix_request_audit_user_id_external_id" in indexes

        plan_rows = conn.execute(
            text(
                "EXPLAIN QUERY PLAN "
                "SELECT * FROM request_audit "
                "WHERE user_id = 1 "
                "ORDER BY created_at DESC, id DESC "
                "LIMIT 20"
            )
        ).fetchall()
        plan_text = " ".join(str(row) for row in plan_rows)
        assert "ix_request_audit_user_id_created_at" in plan_text, (
            f"Expected SQLite to use composite (user_id, created_at) index, got: {plan_text}"
        )
        assert "USE TEMP B-TREE FOR ORDER BY" not in plan_text, (
            f"Expected index-ordered scan without temp B-tree, got: {plan_text}"
        )

        # Non-terminal status lookup uses (user_id, result, created_at)
        non_term_plan = " ".join(
            str(row)
            for row in conn.execute(
                text(
                    "EXPLAIN QUERY PLAN "
                    "SELECT id, title, external_id, result, created_at, media_type "
                    "FROM request_audit "
                    "WHERE user_id = 1 "
                    "AND result IN ('submitted', 'approved', 'error', 'queued', 'pending', 'requested') "
                    "AND created_at <= '2026-01-01 00:00:00'"
                )
            ).fetchall()
        )
        assert "ix_request_audit_user_id_result_created_at" in non_term_plan, (
            f"Expected SQLite to use (user_id, result, created_at) index, got: {non_term_plan}"
        )

        # Completed show lookup uses (user_id, result, created_at)
        completed_show_plan = " ".join(
            str(row)
            for row in conn.execute(
                text(
                    "EXPLAIN QUERY PLAN "
                    "SELECT id, title, external_id, result, created_at, media_type "
                    "FROM request_audit "
                    "WHERE user_id = 1 "
                    "AND result = 'completed' "
                    "AND lower(media_type) IN ('show', 'series') "
                    "AND created_at <= '2026-01-01 00:00:00'"
                )
            ).fetchall()
        )
        assert "ix_request_audit_user_id_result_created_at" in completed_show_plan, (
            f"Expected SQLite to use (user_id, result, created_at) index for completed shows, got: {completed_show_plan}"
        )

        # external_id lookup uses (user_id, external_id)
        ext_plan = " ".join(
            str(row)
            for row in conn.execute(
                text(
                    "EXPLAIN QUERY PLAN "
                    "SELECT id FROM request_audit "
                    "WHERE user_id = 1 AND external_id IN ('rk-1', '42') "
                    "AND result NOT IN ('cancelled', 'rejected') "
                    "LIMIT 1"
                )
            ).fetchall()
        )
        assert "ix_request_audit_user_id_external_id" in ext_plan, (
            f"Expected SQLite to use (user_id, external_id) index, got: {ext_plan}"
        )

    test_engine.dispose()


def _install_counted_upstreams(
    monkeypatch,
    *,
    delay: float = 0.0,
    downloads: list[dict] | None = None,
    radarr_movies: list[dict] | None = None,
    radarr_queue: list[dict] | None = None,
    radarr_tags: set[int] | None = None,
    sonarr_series: list[dict] | None = None,
    sonarr_queue: list[dict] | None = None,
    sonarr_tags: set[int] | None = None,
    watchlist: list[dict] | None = None,
    limit_summary: dict | None = None,
) -> dict[str, int]:
    """Patch all live upstream clients used by get_my_requests and record call counts."""
    counts = {
        "downloads": 0,
        "radarr_queue": 0,
        "radarr_tags": 0,
        "sonarr_queue": 0,
        "sonarr_tags": 0,
        "watchlist": 0,
        "pulsarr_quota": 0,
        "radarr_library": 0,
        "sonarr_library": 0,
    }

    async def fake_downloads(_user):
        counts["downloads"] += 1
        if delay:
            await asyncio.sleep(delay)
        return {"available": True, "downloads": list(downloads or [])}

    async def fake_radarr_library():
        counts["radarr_library"] += 1
        return list(radarr_movies or [])

    async def fake_radarr_queue():
        counts["radarr_queue"] += 1
        if delay:
            await asyncio.sleep(delay)
        return list(radarr_queue or [])

    async def fake_radarr_tags(_username: str):
        counts["radarr_tags"] += 1
        if delay:
            await asyncio.sleep(delay)
        return set(radarr_tags or set())

    async def fake_sonarr_library():
        counts["sonarr_library"] += 1
        return list(sonarr_series or [])

    async def fake_sonarr_queue():
        counts["sonarr_queue"] += 1
        if delay:
            await asyncio.sleep(delay)
        return list(sonarr_queue or [])

    async def fake_sonarr_tags(_username: str):
        counts["sonarr_tags"] += 1
        if delay:
            await asyncio.sleep(delay)
        return set(sonarr_tags or set())

    async def fake_watchlist(_token: str):
        counts["watchlist"] += 1
        if delay:
            await asyncio.sleep(delay)
        return list(watchlist or [])

    async def fake_quota(_pid: str):
        counts["pulsarr_quota"] += 1
        if delay:
            await asyncio.sleep(delay)
        return limit_summary if limit_summary is not None else {
            "movie": {"used": 1, "limit": 5, "exceeded": False},
            "show": {"used": 0, "limit": 5, "exceeded": False},
            "pending_items": [],
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_downloads)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_library)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_library_series", fake_sonarr_library)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_quota)

    return counts


def test_offset_gt_0_terminal_page_skips_all_live_upstream_fanout(
    client: TestClient, perf_user: User, db: Session, monkeypatch
):
    """offset > 0 page with only completed/cancelled/rejected movies makes zero live
    upstream calls while preserving availability metadata and response contract.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 2, 1, tzinfo=UTC)

    # 50 newer rows (page 1) + 5 older terminal rows (page 2, offset=50)
    older_specs = [
        ("Older Completed Movie", "movie", "completed"),
        ("Older Cancelled Movie", "movie", "cancelled"),
        ("Older Rejected Movie", "movie", "rejected"),
        ("Older Cancelled Show", "show", "cancelled"),
        ("Older Rejected Show", "show", "rejected"),
    ]
    for idx, (title, media_type, result) in enumerate(older_specs):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type=media_type,
                title=title,
                external_id=f"rk-term-{idx}",
                backend="pulsarr",
                result=result,
                detail=json.dumps({"year": 2022, "tmdb_id": 81000 + idx}),
                created_at=base_time + timedelta(minutes=idx),
            )
        )
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Page One Film {idx:02d}",
                external_id=f"rk-p1-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()

    counts = _install_counted_upstreams(
        monkeypatch,
        radarr_movies=[
            {
                "id": 4001,
                "title": "Older Completed Movie",
                "year": 2022,
                "tmdbId": 81000,
                "hasFile": True,
                "monitored": True,
                "images": [{"coverType": "poster", "remoteUrl": "https://img.example/older.jpg"}],
            }
        ],
    )

    client.cookies.set(COOKIE_NAME, issue_session(perf_user.id))

    # Page 2 (offset=50): all rows are terminal -> zero live upstream calls
    resp_p2 = client.get("/api/requests/me?limit=50&offset=50")
    assert resp_p2.status_code == 200
    body2 = resp_p2.json()
    assert set(body2.keys()) == {"requests", "quota", "has_more", "degraded", "maintenance"}
    assert body2["quota"] is None
    assert body2["has_more"] is False
    assert len(body2["requests"]) == 5

    assert counts["downloads"] == 0
    assert counts["radarr_queue"] == 0
    assert counts["radarr_tags"] == 0
    assert counts["sonarr_queue"] == 0
    assert counts["sonarr_tags"] == 0
    assert counts["watchlist"] == 0
    assert counts["pulsarr_quota"] == 0
    # Availability index was still fetched for library metadata/posters
    assert counts["radarr_library"] == 1
    assert counts["sonarr_library"] == 1

    by_title = {r["title"]: r for r in body2["requests"]}
    completed_row = by_title["Older Completed Movie"]
    assert completed_row["status"] == "completed"
    assert completed_row["has_file"] is True
    assert completed_row["in_library"] is True
    assert completed_row["monitored"] is True
    assert completed_row["poster"] == "https://img.example/older.jpg"
    assert by_title["Older Cancelled Movie"]["status"] == "cancelled"
    assert by_title["Older Rejected Movie"]["status"] == "cancelled"
    assert by_title["Older Cancelled Show"]["status"] == "cancelled"
    assert by_title["Older Rejected Show"]["status"] == "cancelled"

    # Page 1 (offset=0) still runs the full concurrent fan-out
    resp_p1 = client.get("/api/requests/me?limit=50&offset=0")
    assert resp_p1.status_code == 200
    body1 = resp_p1.json()
    assert body1["quota"] is not None
    assert body1["has_more"] is True
    assert counts["downloads"] == 1
    assert counts["radarr_queue"] == 1
    assert counts["radarr_tags"] == 1
    assert counts["sonarr_queue"] == 1
    assert counts["sonarr_tags"] == 1
    assert counts["watchlist"] == 1
    assert counts["pulsarr_quota"] == 1


def test_offset_gt_0_mixed_movie_page_fetches_only_needed_services(
    client: TestClient, perf_user: User, db: Session, monkeypatch
):
    """offset > 0 page containing a submitted movie still reports downloading, stuck,
    and held statuses while skipping Plex Discover watchlist and Sonarr queue/tags.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 2, 2, tzinfo=UTC)

    # Older page (offset=50): 1 completed movie + 3 submitted movies (downloading, stuck, held)
    older_rows = [
        ("Old Completed Film", "completed", "rk-old-done"),
        ("Old Active Download Film", "submitted", "rk-old-dl"),
        ("Old Stuck Queue Film", "submitted", "rk-old-stuck"),
        ("Old Held Quota Film", "submitted", "rk-old-held"),
    ]
    for idx, (title, result, rk) in enumerate(older_rows):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=title,
                external_id=rk,
                backend="pulsarr",
                result=result,
                created_at=base_time + timedelta(minutes=idx),
            )
        )
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Recent Film {idx:02d}",
                external_id=f"rk-rec-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()

    counts = _install_counted_upstreams(
        monkeypatch,
        downloads=[
            {
                "hash": "h-dl-1",
                "name": "Old Active Download Film",
                "clean_title": "Old Active Download Film",
                "media_type": "movie",
                "progress": 64.5,
                "download_speed_human": "12 MB/s",
                "eta_human": "2m",
                "stuck": False,
            }
        ],
        radarr_tags={42},
        radarr_queue=[
            {
                "id": 901,
                "title": "Old Stuck Queue Film",
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [{"title": "Manual import required", "messages": ["Quality mismatch"]}],
                "size": 1000,
                "sizeleft": 0,
                "movie": {"title": "Old Stuck Queue Film", "tags": [42]},
            }
        ],
        limit_summary={
            "movie": {"used": 5, "limit": 5, "exceeded": True},
            "show": {"used": 0, "limit": 5, "exceeded": False},
            "pending_items": [
                {"rating_key": "rk-old-held", "title": "Old Held Quota Film", "status": "quota_exceeded"}
            ],
        },
    )

    client.cookies.set(COOKIE_NAME, issue_session(perf_user.id))

    resp = client.get("/api/requests/me?limit=50&offset=50")
    assert resp.status_code == 200
    body = resp.json()
    assert set(body.keys()) == {"requests", "quota", "has_more", "degraded", "maintenance"}

    # Only movie-relevant live services were called; watchlist and Sonarr were skipped
    assert counts["downloads"] == 1
    assert counts["radarr_queue"] == 1
    assert counts["radarr_tags"] == 1
    assert counts["pulsarr_quota"] == 1
    assert counts["watchlist"] == 0
    assert counts["sonarr_queue"] == 0
    assert counts["sonarr_tags"] == 0

    by_title = {r["title"]: r for r in body["requests"]}
    assert by_title["Old Completed Film"]["status"] == "completed"
    assert by_title["Old Active Download Film"]["status"] == "downloading"
    assert by_title["Old Active Download Film"]["progress"] == 64.5
    assert by_title["Old Stuck Queue Film"]["status"] == "stuck"
    assert by_title["Old Held Quota Film"]["status"] == "queued"
    assert by_title["Old Held Quota Film"]["held_reason"] == "quota_exceeded"


def test_offset_gt_0_completed_tv_show_checks_downloads_and_sonarr_without_radarr_or_quota(
    client: TestClient, perf_user: User, db: Session, monkeypatch
):
    """Non-cancelled TV shows (even result='completed') still check downloads and Sonarr
    on offset > 0 pages for partial TV show accuracy, while skipping Radarr, watchlist,
    and Pulsarr quota.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 2, 3, tzinfo=UTC)

    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="show",
            title="Ongoing Series",
            external_id="rk-show-1",
            backend="pulsarr",
            result="completed",
            created_at=base_time,
        )
    )
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Newer Movie {idx:02d}",
                external_id=f"rk-nm-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()

    counts = _install_counted_upstreams(
        monkeypatch,
        sonarr_tags={77},
        sonarr_queue=[
            {
                "id": 501,
                "title": "Ongoing Series S02E01",
                "status": "downloading",
                "size": 1000,
                "sizeleft": 400,
                "series": {"title": "Ongoing Series", "tags": [77]},
            }
        ],
    )

    client.cookies.set(COOKIE_NAME, issue_session(perf_user.id))

    resp = client.get("/api/requests/me?limit=50&offset=50")
    assert resp.status_code == 200
    body = resp.json()
    assert body["quota"] is None
    assert len(body["requests"]) == 1
    assert body["requests"][0]["title"] == "Ongoing Series"
    assert body["requests"][0]["status"] == "downloading"

    assert counts["downloads"] == 1
    assert counts["sonarr_queue"] == 1
    assert counts["sonarr_tags"] == 1
    assert counts["radarr_queue"] == 0
    assert counts["radarr_tags"] == 0
    assert counts["watchlist"] == 0
    assert counts["pulsarr_quota"] == 0


@pytest.mark.asyncio
async def test_offset_gt_0_terminal_page_avoids_upstream_latency(
    perf_user: User, db: Session, monkeypatch
):
    """Under simulated 120ms upstream delays, a warm offset > 0 terminal page completes
    without waiting on live upstream services and is significantly faster than offset == 0.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 2, 4, tzinfo=UTC)
    for idx in range(60):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Latency Movie {idx:02d}",
                external_id=f"rk-lat-{idx}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(minutes=idx),
            )
        )
    db.commit()

    delay = 0.12
    counts = _install_counted_upstreams(monkeypatch, delay=delay)

    # Page 1 warms the availability index and pays the simulated upstream delay
    t0 = time.monotonic()
    p1 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    p1_elapsed = time.monotonic() - t0
    assert len(p1["requests"]) == 50
    assert p1_elapsed >= delay * 0.8

    # Reset counters and measure Page 2 (offset=50, all terminal movies)
    for k in counts:
        counts[k] = 0

    t1 = time.monotonic()
    p2 = await requests_router.get_my_requests(limit=50, offset=50, user=perf_user)
    p2_elapsed = time.monotonic() - t1

    assert len(p2["requests"]) == 10
    assert p2["quota"] is None
    assert p2_elapsed < delay * 0.5, (
        f"Expected terminal offset > 0 page to avoid {delay:.2f}s upstream delay, "
        f"took {p2_elapsed:.3f}s (page 1 took {p1_elapsed:.3f}s)"
    )
    assert p2_elapsed < p1_elapsed * 0.5
    assert counts["downloads"] == 0
    assert counts["radarr_queue"] == 0
    assert counts["sonarr_queue"] == 0
    assert counts["watchlist"] == 0
    assert counts["pulsarr_quota"] == 0

def test_download_index_lookup_and_consumption_parity():
    """_DownloadIndex matches and consumes active downloads identically to linear scan + remove."""
    downloads = [
        {"hash": "h1", "clean_title": "The Matrix (1999)", "progress": 10.0},
        {"hash": "h2", "title": "Inception 2010 1080p WEB-DL", "progress": 20.0},
        {"hash": "h3", "title": "Inception", "progress": 30.0},
        {"hash": "h4", "title": "Dune: Part Two", "progress": 40.0},
        {"hash": "h5", "title": "Dune 2021 2160p REMUX", "progress": 50.0},
        {"hash": "h6", "clean_title": "Severance - S02E01", "progress": 60.0},
        {"hash": "h7", "title": "Some Release", "base_title": "Andor", "progress": 70.0},
        {"hash": "h8", "title": "The", "progress": 80.0},
        {"hash": "h9", "title": "", "progress": 90.0},
        {"hash": "h10", "title": "Unmatched Film", "progress": 95.0},
    ]

    index = requests_router._DownloadIndex(downloads)
    linear_unmatched = list(downloads)

    def linear_pop(title: str):
        for dl in linear_unmatched:
            dl_raw_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or ""
            dl_match_name = (
                dl.get("base_title")
                or requests_router._strip_episode_suffix(dl_raw_name)
                or dl_raw_name
            )
            if requests_router._matches_title(title, dl_match_name):
                linear_unmatched.remove(dl)
                return dl
        return None

    probes = [
        "The Matrix",
        "Dune",  # must skip "Dune: Part Two" and match "Dune 2021 2160p REMUX"
        "Inception",  # earlier fuzzy match h2 wins before exact match h3
        "Inception",  # second query consumes h3
        "Severance",
        "Andor",
        "The",  # stop-word-only title
        "",
        "!!!",
        "Nonexistent Movie",
    ]

    for probe in probes:
        assert index.pop_match(probe) == linear_pop(probe), (
            f"_DownloadIndex mismatch for probe={probe!r}"
        )

    assert index.remaining() == linear_unmatched
    assert [d["hash"] for d in index.remaining()] == ["h4", "h9", "h10"]

    # Media-type isolation, untyped fallback, and stuck/severity preference
    typed_downloads = [
        {"hash": "m1", "clean_title": "Fargo (1996)", "base_title": "Fargo", "media_type": "movie", "state": "downloading", "progress": 30.0},
        {"hash": "s1", "clean_title": "Fargo - S01E01", "base_title": "Fargo", "media_type": "show", "state": "downloading", "progress": 40.0},
        {"hash": "s2", "clean_title": "Fargo - S01E02", "base_title": "Fargo", "media_type": "show", "stuck": True, "stuck_reason": "stalled", "progress": 10.0},
        {"hash": "s3", "clean_title": "Fargo - S01E03", "base_title": "Fargo", "media_type": "show", "stuck": True, "stuck_reason": "no_space", "progress": 5.0},
        {"hash": "u1", "clean_title": "Untyped Release", "progress": 50.0},
    ]
    typed_index = requests_router._DownloadIndex(typed_downloads)

    # Same-title movie query only matches the movie download, leaving show episodes untouched
    assert typed_index.has_match("Fargo", media_type="movie") is True
    assert typed_index.pop_match("Fargo", media_type="movie")["hash"] == "m1"
    assert typed_index.has_match("Fargo", media_type="movie") is False
    assert typed_index.has_match("Fargo", media_type="show") is True
    assert typed_index.has_match("Fargo", media_type="series") is True
    assert typed_index.has_match("Fargo", media_type="tv") is True

    # Show pop_match prefers highest-severity stuck episode (no_space before stalled before downloading)
    assert typed_index.pop_match("Fargo", media_type="series")["hash"] == "s3"
    assert typed_index.pop_match("Fargo", media_type="tv")["hash"] == "s2"
    assert typed_index.pop_match("Fargo", media_type="show")["hash"] == "s1"
    assert typed_index.has_match("Fargo", media_type="show") is False

    # Untyped download matches when queried with an explicit media_type or without media_type
    assert typed_index.has_match("Untyped Release", media_type="movie") is True
    assert typed_index.has_match("Untyped Release", media_type="show") is True
    assert typed_index.pop_match("Untyped Release", media_type="show")["hash"] == "u1"
    assert typed_index.remaining() == []


def test_queue_index_lookup_severity_and_single_diagnosis_parity(monkeypatch):
    """_QueueIndex preserves multi-episode worst-severity selection and diagnoses once per match."""
    radarr_queue = [
        {
            "id": 1,
            "title": "Dune.2021.1080p.WEB-DL",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "movie": {"title": "Dune"},
        },
        {
            "id": 2,
            "title": "Dune.Part.Two.2024.1080p",
            "status": "delay",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "queued",
            "movie": {"title": "Dune: Part Two"},
        },
        {
            "id": 3,
            "title": "The.2020.1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "movie": {"title": "The"},
        },
        {
            "id": 4,
            "title": "Inception 2010 1080p",
            "status": "delay",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "queued",
        },
    ]
    sonarr_queue = [
        {
            "id": 101,
            "title": "Severance.S02E01.1080p",
            "status": "completed",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "importPending",
            "series": {"title": "Severance"},
        },
        {
            "id": 102,
            "title": "Severance.S02E02.1080p",
            "status": "completed",
            "trackedDownloadStatus": "warning",
            "trackedDownloadState": "importBlocked",
            "statusMessages": [{"title": "x", "messages": ["Not enough free space to import"]}],
            "series": {"title": "Severance (2022)"},
        },
        {
            "id": 103,
            "title": "Severance.S02E03.1080p",
            "status": "completed",
            "trackedDownloadStatus": "warning",
            "trackedDownloadState": "importFailed",
            "statusMessages": [{"title": "x", "messages": ["No files found are eligible for import"]}],
            "series": {"title": "Severance"},
        },
        {
            "id": 201,
            "title": "Andor.S01E01.1080p",
            "status": "delay",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "queued",
            "series": {"title": "Andor"},
        },
        {
            "id": 202,
            "title": "Andor.S01E02.1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "series": {"title": "Andor"},
        },
    ]

    queue_index = requests_router._QueueIndex(radarr_queue, sonarr_queue)
    probes = [
        ("Dune", "movie"),
        ("Dune Part Two", "movie"),
        ("The", "movie"),
        ("Inception", "movie"),
        ("Severance", "show"),
        ("Andor", "series"),
        ("Severance", "movie"),
        ("", "movie"),
        ("Unknown Title", "show"),
    ]
    for title, media_type in probes:
        indexed = requests_router._match_queue_record(
            title, media_type, radarr_queue, sonarr_queue, queue_index=queue_index
        )
        linear = requests_router._match_queue_record(
            title, media_type, radarr_queue, sonarr_queue
        )
        assert indexed == linear, (
            f"_QueueIndex mismatch for title={title!r}, media_type={media_type!r}"
        )

    # Confirm multi-episode Severance picks the worst severity (id=102 NO_SPACE)
    # and only invokes diagnose_arr_record once per matched episode (3 calls, not 6).
    real_diagnose = requests_router.diagnose_arr_record
    diag_calls = 0

    def counting_diagnose(record):
        nonlocal diag_calls
        diag_calls += 1
        return real_diagnose(record)

    monkeypatch.setattr(requests_router, "diagnose_arr_record", counting_diagnose)
    best = queue_index.find("Severance", "show")
    assert best is not None and best["id"] == 102
    assert diag_calls == 3, f"Expected 1 diagnose_arr_record call per matched record, got {diag_calls}"


def test_pending_item_index_lookup_and_precedence_parity():
    """_PendingItemIndex matches rating_key and titles in original list order identically to linear scan."""
    pending_items = [
        {"title": "Dune", "rating_key": "rk-other", "status": "pending_approval"},
        {"title": "Unrelated Movie", "rating_key": "rk-dune", "status": "quota_exceeded"},
        {"title": "Inception 2010", "rating_key": "rk-inc", "status": "quota_exceeded"},
        {"title": "The", "rating_key": "rk-the", "status": "pending_approval"},
        {"title": "   ", "rating_key": "rk-blank-title", "status": "quota_exceeded"},
    ]
    limit_summary = {
        "movie": {"exceeded": False, "watchlist_cap_exceeded": False},
        "show": {"exceeded": False, "watchlist_cap_exceeded": False},
        "pending_items": pending_items,
    }
    pending_index = requests_router._PendingItemIndex(pending_items)

    probes = [
        # Earlier title match beats later rating_key match (preserves linear order)
        ("rk-dune", "Dune"),
        # Rating-key-only match when title doesn't match earlier items
        ("rk-dune", "Completely Different Title"),
        # Single-word title with year
        (None, "Inception"),
        # Stop-word-only title
        (None, "The"),
        # Blank-title item matched via rating_key
        ("rk-blank-title", ""),
        # Non-matching probe
        ("rk-missing", "Unknown Film"),
        # Empty probe
        (None, ""),
    ]

    for rk, title in probes:
        indexed = requests_router._resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title=title,
            media_type="movie",
            rating_key=rk,
            limit_summary=limit_summary,
            pending_index=pending_index,
        )
        linear = requests_router._resolve_held_reason(
            status_val="queued",
            in_library=False,
            has_file=False,
            title=title,
            media_type="movie",
            rating_key=rk,
            limit_summary=limit_summary,
        )
        assert indexed == linear, f"_PendingItemIndex mismatch for rk={rk!r}, title={title!r}"

    # Guard None / missing pending_items safely
    empty_index = requests_router._PendingItemIndex(None)
    assert empty_index.find("rk-1", "Dune") is None


@pytest.mark.asyncio
async def test_get_my_requests_indexed_title_scans_bounded_calls_and_cache_reuse(
    perf_user: User, db: Session, monkeypatch
):
    """GET /api/requests/me keeps _matches_title calls bounded and reuses the LRU cache across polls."""
    requests_router.build_availability_index.cache_clear()
    requests_router._resolve_plex_url.cache_clear()

    # Create 50 audit rows + 150 watchlist items + 60 downloads + 60 radarr + 60 sonarr + 60 pending.
    # An unindexed scan would run >25,000 _matches_title calls per poll and evict the 16,384 cache.
    for i in range(50):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="show" if i % 5 == 0 else "movie",
                title=f"Chronicle{i:03d} Solaris{i:03d}",
                external_id=f"rk-audit-{i:03d}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
            )
        )
    db.commit()

    active_downloads = [
        # Fuzzy matches (year / episode suffix) for first 5 audit rows
        {
            "hash": f"dl-audit-{i}",
            "clean_title": f"Chronicle{i:03d} Solaris{i:03d} - S01E01"
            if i % 5 == 0
            else f"Chronicle{i:03d} Solaris{i:03d} 2024 1080p",
            "progress": 42.0,
        }
        for i in range(5)
    ] + [
        {
            "hash": f"dl-extra-{i}",
            "clean_title": f"Nebula{i:03d} Drift{i:03d} 2024",
            "progress": 15.0,
        }
        for i in range(55)
    ]

    radarr_queue = [
        {
            "id": 1000 + i,
            "title": f"Chronicle{i:03d} Solaris{i:03d} 2024 1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "movie": {"title": f"Chronicle{i:03d} Solaris{i:03d} 2024", "tags": [1]},
        }
        for i in range(5, 10)
    ] + [
        {
            "id": 2000 + i,
            "title": f"Vortex{i:03d} Echo{i:03d}",
            "status": "delay",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "queued",
            "movie": {"title": f"Vortex{i:03d} Echo{i:03d}", "tags": [1]},
        }
        for i in range(55)
    ]

    sonarr_queue = [
        {
            "id": 3000 + i,
            "title": f"Citadel{i:03d} Meridian{i:03d}",
            "status": "delay",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "queued",
            "series": {"title": f"Citadel{i:03d} Meridian{i:03d}", "tags": [2]},
        }
        for i in range(60)
    ]

    watchlist_items = [
        {
            "rating_key": f"rk-wl-{i:03d}",
            "title": f"Horizon{i:03d} Voyager{i:03d}",
            "year": 2023,
            "media_type": "movie" if i % 2 == 0 else "show",
        }
        for i in range(150)
    ]

    pending_items = [
        {
            "rating_key": f"rk-pending-only-{i:03d}",
            "title": f"Chronicle{i:03d} Solaris{i:03d} 2024",
            "status": "quota_exceeded",
        }
        for i in range(10, 15)
    ] + [
        {
            "rating_key": f"rk-other-pending-{i:03d}",
            "title": f"Lantern{i:03d} Summit{i:03d}",
            "status": "pending_approval",
        }
        for i in range(55)
    ]

    limit_summary = {
        "movie": {"exceeded": True, "watchlist_cap_exceeded": False},
        "show": {"exceeded": False, "watchlist_cap_exceeded": False},
        "pending_items": pending_items,
    }

    async def fake_dl(_user):
        return {"available": True, "downloads": active_downloads}

    async def fake_empty_list():
        return []

    async def fake_radarr_queue():
        return radarr_queue

    async def fake_radarr_tags(_username: str):
        return {1}

    async def fake_sonarr_queue():
        return sonarr_queue

    async def fake_sonarr_tags(_username: str):
        return {2}

    async def fake_watchlist(_token: str):
        return watchlist_items

    async def fake_limit_summary(_pid: str):
        return limit_summary

    async def fake_resolve_pid(_user, **_kwargs):
        return "pul-perf"

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_empty_list)
    monkeypatch.setattr(sonarr, "get_library_series", fake_empty_list)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(requests_router, "resolve_pulsarr_user_id", fake_resolve_pid)

    real_matches_title = requests_router._matches_title
    real_matches_title.cache_clear()
    call_count = 0

    def counting_matches_title(title_a: str, title_b: str) -> bool:
        nonlocal call_count
        call_count += 1
        return real_matches_title(title_a, title_b)

    monkeypatch.setattr(requests_router, "_matches_title", counting_matches_title)

    # Poll 1: warm the cache
    payload1 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    poll1_calls = call_count
    info1 = real_matches_title.cache_info()

    by_title = {item["title"]: item for item in payload1["requests"]}
    assert by_title["Chronicle001 Solaris001"]["status"] == "downloading"
    assert by_title["Chronicle006 Solaris006"]["status"] == "downloading"
    assert by_title["Chronicle011 Solaris011"]["held_reason"] == "quota_exceeded"
    assert 0 < poll1_calls < 200, f"Expected tightly bounded _matches_title calls, got {poll1_calls}"
    assert info1.currsize < info1.maxsize

    # Poll 2: repeated poll must reuse the warm LRU cache with zero new misses
    call_count = 0
    payload2 = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
    poll2_calls = call_count
    info2 = real_matches_title.cache_info()

    assert len(payload2["requests"]) == len(payload1["requests"])
    assert poll2_calls == poll1_calls
    assert info2.hits > info1.hits, (
        f"Expected non-zero _matches_title cache hits on repeated poll, got {info1} -> {info2}"
    )
    assert info2.misses == info1.misses, (
        f"Expected zero new _matches_title cache misses on repeated poll, got {info1} -> {info2}"
    )


@pytest.mark.asyncio
async def test_get_my_requests_paginates_lightweight_projections_and_hydrates_only_page_rows(
    perf_user: User, db: Session, monkeypatch
):
    """get_my_requests scans only lightweight 5-column projections in bounded LIMIT batches
    and hydrates full RequestAudit ORM rows (with large detail payloads) only for the
    final page slice, skipping the IN hydration query when the page is empty.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 3, 1, tzinfo=UTC)
    large_note = "x" * 4096

    # Seed 70 older duplicate rows (for titles 349..280) + 350 unique rows (0..349) = 420 rows
    for idx in range(70):
        dup_idx = 349 - idx
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Archive Film {dup_idx:03d}",
                external_id=f"rk-arch-{dup_idx:03d}",
                backend="pulsarr",
                result="cancelled",
                detail=json.dumps({"year": 2020, "note": large_note}),
                created_at=base_time + timedelta(minutes=idx),
            )
        )
    for i in range(350):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Archive Film {i:03d}",
                external_id=f"rk-arch-{i:03d}",
                backend="pulsarr",
                # 006 is still pending; every other row is finished.
                result="submitted" if i == 6 else "completed",
                detail=json.dumps({"year": 2024, "note": large_note}),
                created_at=base_time + timedelta(minutes=100 + i),
            )
        )
    db.commit()

    # Both titles live deep in history. A pending older request (006) must still suppress
    # its synthetic page-1 card via all_audit_titles / all_audit_external_ids, while a
    # completed one (005) that is downloading again must surface.
    downloads = [
        {
            "hash": "hash-old-redownload",
            "name": "Archive Film 005",
            "clean_title": "Archive Film 005",
            "media_type": "movie",
            "progress": 50.0,
        },
        {
            "hash": "hash-fresh-dl",
            "name": "Fresh Unmatched Film",
            "clean_title": "Fresh Unmatched Film",
            "media_type": "movie",
            "progress": 10.0,
        },
    ]
    watchlist = [
        {
            "rating_key": "rk-arch-006",
            "title": "Archive Film 006",
            "year": 2024,
            "media_type": "movie",
        },
        {
            "rating_key": "rk-fresh-wl",
            "title": "Fresh Watchlist Film",
            "year": 2025,
            "media_type": "movie",
        },
    ]

    async def fake_dl(_user):
        return {"available": True, "downloads": downloads}

    async def fake_watchlist(_token: str):
        return watchlist

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    # Capture SQL statements executed against request_audit
    executed_queries: list[tuple[str, object]] = []

    def _on_before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        if "request_audit" in statement.lower():
            executed_queries.append((statement, parameters))

    event.listen(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)
    try:
        # --- Page 1 (offset=0, limit=20) ---
        executed_queries.clear()
        page1 = await requests_router.get_my_requests(limit=20, offset=0, user=perf_user)
        page1_queries = list(executed_queries)

        proj_queries_p1 = [
            (sql, params) for sql, params in page1_queries if "limit ?" in sql.lower()
        ]
        non_term_queries_p1 = [
            (sql, params)
            for sql, params in page1_queries
            if "request_audit.result in (" in sql.lower()
        ]
        hydrate_queries_p1 = [
            (sql, params)
            for sql, params in page1_queries
            if "request_audit.id in (" in sql.lower()
        ]
        assert len(proj_queries_p1) == 1, (
            f"Expected page 1 to exit early after 1 bounded projection batch, got {len(proj_queries_p1)}"
        )
        assert len(non_term_queries_p1) == 1, (
            f"Expected 1 indexed non-terminal projection query beyond page 1, got {len(non_term_queries_p1)}"
        )
        assert (
            len(proj_queries_p1) + len(non_term_queries_p1) + len(hydrate_queries_p1)
            == len(page1_queries)
        ), f"Unexpected unbounded request_audit query in {[q[0] for q in page1_queries]}"
        for sql, _params in proj_queries_p1:
            assert "request_audit.detail" not in sql.lower(), (
                f"Projection query must not read detail payload: {sql}"
            )
            assert "order by request_audit.created_at desc, request_audit.id desc" in sql.lower()
        for sql, _params in non_term_queries_p1:
            assert "request_audit.detail" not in sql.lower(), (
                f"Non-terminal projection query must not read detail payload: {sql}"
            )
        assert len(hydrate_queries_p1) == 1
        assert len(hydrate_queries_p1[0][1]) == 20, (
            f"Expected at most 20 hydrated IDs on page 1, got {len(hydrate_queries_p1[0][1])}"
        )

        assert page1["has_more"] is True
        p1_titles = [r["title"] for r in page1["requests"]]
        assert p1_titles[:20] == [f"Archive Film {349 - i:03d}" for i in range(20)]
        assert page1["requests"][0]["year"] == 2024
        # Pending rows from later batches still suppress synthetic page-1 cards;
        # completed ones do not hide a fresh download of the same title.
        assert "Archive Film 005" in p1_titles
        assert "Archive Film 006" not in p1_titles
        assert "Fresh Unmatched Film" in p1_titles
        assert "Fresh Watchlist Film" in p1_titles

        # --- Page 2 (offset=20, limit=20) ---
        executed_queries.clear()
        page2 = await requests_router.get_my_requests(limit=20, offset=20, user=perf_user)
        page2_queries = list(executed_queries)

        proj_queries_p2 = [
            (sql, params) for sql, params in page2_queries if "limit ?" in sql.lower()
        ]
        hydrate_queries_p2 = [
            (sql, params) for sql, params in page2_queries if " in (" in sql.lower()
        ]
        # Only 41 unique rows needed (offset=20 + limit=20 + 1); stops in 1 bounded batch (LIMIT 64)
        assert len(proj_queries_p2) == 1, (
            f"Expected offset>0 to stop after 1 bounded batch, ran {len(proj_queries_p2)} queries"
        )
        assert "request_audit.detail" not in proj_queries_p2[0][0].lower()
        assert proj_queries_p2[0][1][-1] <= 64, (
            f"Expected bounded SQL LIMIT <= 64 for offset=20, limit=20, got {proj_queries_p2[0][1]}"
        )
        assert len(hydrate_queries_p2) == 1
        assert len(hydrate_queries_p2[0][1]) == 20

        assert page2["has_more"] is True
        p2_titles = [r["title"] for r in page2["requests"]]
        assert p2_titles == [f"Archive Film {329 - i:03d}" for i in range(20)]
        assert set(p1_titles).isdisjoint(set(p2_titles))

        # --- Empty page past end (offset=500, limit=20) ---
        executed_queries.clear()
        empty_page = await requests_router.get_my_requests(limit=20, offset=500, user=perf_user)
        empty_queries = list(executed_queries)

        hydrate_queries_empty = [
            (sql, params) for sql, params in empty_queries if " in (" in sql.lower()
        ]
        assert len(hydrate_queries_empty) == 0, (
            "Expected IN hydration query to be skipped when page_ids is empty"
        )
        assert empty_page["requests"] == []
        assert empty_page["has_more"] is False
    finally:
        event.remove(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)


def test_paginated_audit_projections_keyset_tiebreaker_and_cancelled_suppression(
    perf_user: User, db: Session, monkeypatch
):
    """Strict (created_at, id) keyset pagination handles identical timestamps across batch
    boundaries without skipping or duplicating rows, preserves newest-first cancelled/rejected
    suppression semantics, and uses ix_request_audit_user_id_created_at.
    """
    # Force many small batches so identical timestamps span multiple cursor boundaries
    monkeypatch.setattr(requests_router, "_AUDIT_PROJECTION_MIN_BATCH", 15)
    monkeypatch.setattr(requests_router, "_AUDIT_PROJECTION_MAX_BATCH", 15)

    same_ts = datetime(2026, 4, 1, 12, 0, 0, tzinfo=UTC)

    # Older submitted rows that will be superseded by newer cancelled/rejected rows
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Superseded Cancelled Film",
            external_id="rk-sup-cancel",
            backend="pulsarr",
            result="submitted",
            created_at=same_ts,
        )
    )
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Superseded Rejected Film",
            external_id="rk-sup-reject",
            backend="pulsarr",
            result="submitted",
            created_at=same_ts,
        )
    )

    # 80 unique rows all sharing the exact same created_at timestamp
    for i in range(80):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"TieBreak Film {i:03d}",
                external_id=f"rk-tie-{i:03d}",
                backend="pulsarr",
                result="completed",
                created_at=same_ts,
            )
        )

    # Newer cancelled and rejected rows with higher IDs (same timestamp -> newer by id DESC)
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Superseded Cancelled Film",
            external_id="rk-sup-cancel",
            backend="pulsarr",
            result="cancelled",
            created_at=same_ts,
        )
    )
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Superseded Rejected Film",
            external_id="rk-sup-reject",
            backend="pulsarr",
            result="rejected",
            created_at=same_ts,
        )
    )
    db.commit()

    # Compute expected newest-first deduplicated IDs and non-terminal suppression sets
    all_rows = list(
        db.exec(
            select(RequestAudit)
            .where(RequestAudit.user_id == perf_user.id)
            .order_by(RequestAudit.created_at.desc(), RequestAudit.id.desc())
        ).all()
    )
    ref_ids: list[int] = []
    ref_titles: set[tuple[str | None, str]] = set()
    ref_ext_ids: set[str] = set()
    seen_audit_keys: set[tuple[str | None, str]] = set()
    seen_norm_titles: set[tuple[str | None, str]] = set()
    for audit in all_rows:
        norm_title = requests_router._normalize_title(audit.title)
        norm_mt = requests_router._normalize_media_type(audit.media_type)
        title_key = (norm_mt, norm_title) if norm_title else None
        ext_id = str(audit.external_id).strip() if audit.external_id else ""
        dedup_key = (norm_mt, f"ext:{ext_id}") if ext_id else title_key

        if (dedup_key and dedup_key in seen_audit_keys) or (
            title_key and title_key in seen_norm_titles
        ):
            continue

        if dedup_key:
            seen_audit_keys.add(dedup_key)
        if title_key:
            seen_norm_titles.add(title_key)

        result = (audit.result or "").strip().lower()
        if result not in {"cancelled", "rejected", "completed"}:
            if title_key:
                ref_titles.add(title_key)
            if ext_id:
                ref_ext_ids.add(ext_id)

        ref_ids.append(audit.id)
    assert len(ref_ids) == 82

    # Walk every page via _fetch_paginated_audit_records and assert exact parity
    collected_ids: list[int] = []
    page_size = 20
    offset = 0
    while True:
        records, has_more, all_titles, all_ext_ids = requests_router._fetch_paginated_audit_records(
            db,
            user_id=perf_user.id,
            effective_limit=page_size,
            effective_offset=offset,
        )
        if offset == 0:
            assert all_titles == ref_titles
            assert all_ext_ids == ref_ext_ids
            # Cancelled/rejected newer rows must keep older submitted rows excluded
            assert (
                "movie",
                requests_router._normalize_title("Superseded Cancelled Film"),
            ) not in all_titles
            assert "rk-sup-cancel" not in all_ext_ids
            assert (
                "movie",
                requests_router._normalize_title("Superseded Rejected Film"),
            ) not in all_titles
            assert "rk-sup-reject" not in all_ext_ids
        else:
            assert all_titles == set()
            assert all_ext_ids == set()

        collected_ids.extend(r.id for r in records)
        expected_has_more = (offset + page_size) < len(ref_ids)
        assert has_more is expected_has_more, (
            f"has_more mismatch at offset={offset}: got {has_more}, expected {expected_has_more}"
        )
        if not has_more:
            break
        offset += page_size

    assert collected_ids == ref_ids

    # Verify SQLite uses ix_request_audit_user_id_created_at for the keyset cursor query
    with db_mod.engine.connect() as conn:
        plan_rows = conn.execute(
            text(
                "EXPLAIN QUERY PLAN "
                "SELECT id, title, external_id, result, created_at "
                "FROM request_audit "
                "WHERE user_id = :uid "
                "AND created_at <= :ts AND (created_at < :ts OR id < :last_id) "
                "ORDER BY created_at DESC, id DESC "
                "LIMIT 25"
            ),
            {"uid": perf_user.id, "ts": "2026-04-01 12:00:00", "last_id": 50},
        ).fetchall()
        plan_text = " ".join(str(row) for row in plan_rows)
        assert "ix_request_audit_user_id_created_at" in plan_text, (
            f"Expected keyset projection query to use composite index, got: {plan_text}"
        )
        assert "USE TEMP B-TREE FOR ORDER BY" not in plan_text, (
            f"Expected index-ordered keyset scan without temp B-tree, got: {plan_text}"
        )


@pytest.mark.asyncio
async def test_page1_constant_query_count_with_2000_terminal_rows_and_5_active_rows(
    perf_user: User, db: Session, monkeypatch
):
    """Benchmark & regression test: 2,000 terminal RequestAudit rows + 5 active rows execute
    a constant number of SQLite queries on page 1 (never falling back to full-history scans),
    preserve newest-row-wins deduplication, watchlist suppression, completed-show pinning,
    and skip iterating older_non_terminal_audits when downloads and queues are empty.
    """
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2025, 1, 1, tzinfo=UTC)

    # 5 active rows deep in history (oldest timestamps, well beyond page 1):
    # - Active 0: matches an active download (must pin onto page 1)
    # - Active 1: matches a Plex Watchlist item (must suppress synthetic wl-* card)
    # - Active 2: superseded by a newer cancelled row on page 1 (must NOT suppress wl-* card)
    # - Active 3..4: other older active requests
    active_specs = [
        ("Active Pinned Movie", "rk-act-0", "movie"),
        ("Active Watchlisted Movie", "rk-act-1", "movie"),
        ("Superseded Active Movie", "rk-act-2", "movie"),
        ("Active Older Movie 3", "rk-act-3", "movie"),
        ("Active Older Movie 4", "rk-act-4", "movie"),
    ]
    for idx, (title, ext_id, media_type) in enumerate(active_specs):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type=media_type,
                title=title,
                external_id=ext_id,
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
                created_at=base_time + timedelta(seconds=idx),
            )
        )

    # 1 older completed TV show (non-terminal per _is_terminal_audit; must pin when downloading)
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="show",
            title="Completed Older Show",
            external_id="rk-old-show",
            backend="pulsarr",
            result="completed",
            detail=json.dumps({"year": 2023}),
            created_at=base_time + timedelta(seconds=10),
        )
    )

    # 2,000 terminal rows (1,999 completed/cancelled/rejected + 1 newer cancelled row superseding Active 2)
    terminal_statuses = ("completed", "cancelled", "rejected")
    for i in range(1999):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Historical Terminal {i:04d}",
                external_id=f"rk-hist-{i:04d}",
                backend="pulsarr",
                result=terminal_statuses[i % 3],
                detail=json.dumps({"year": 2022}),
                created_at=base_time + timedelta(minutes=1 + i),
            )
        )
    # Newest row on page 1: cancelled row superseding "Superseded Active Movie"
    db.add(
        RequestAudit(
            user_id=perf_user.id,
            media_type="movie",
            title="Superseded Active Movie",
            external_id="rk-act-2",
            backend="pulsarr",
            result="cancelled",
            detail=json.dumps({"year": 2024}),
            created_at=base_time + timedelta(minutes=2500),
        )
    )
    db.commit()

    current_downloads: list[dict] = []
    current_watchlist: list[dict] = [
        {
            "rating_key": "rk-act-1",
            "title": "Active Watchlisted Movie",
            "year": 2024,
            "media_type": "movie",
        },
        {
            "rating_key": "rk-fresh-wl-2000",
            "title": "Fresh Watchlist Title",
            "year": 2025,
            "media_type": "movie",
        },
    ]

    async def fake_dl(_user):
        return {"available": True, "downloads": list(current_downloads)}

    async def fake_watchlist(_token: str):
        return list(current_watchlist)

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    # Track _match_queue_record titles to verify empty downloads/queues skip older_non_terminal iteration
    matched_queue_titles: set[str] = set()
    orig_match_queue = requests_router._match_queue_record

    def counted_match_queue(title, *args, **kwargs):
        matched_queue_titles.add(title)
        return orig_match_queue(title, *args, **kwargs)

    monkeypatch.setattr(requests_router, "_match_queue_record", counted_match_queue)

    executed_queries: list[tuple[str, object]] = []

    def _on_before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        if "request_audit" in statement.lower():
            executed_queries.append((statement, parameters))

    event.listen(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)
    try:
        # Case 1: Idle poll (no active downloads, no queues)
        executed_queries.clear()
        matched_queue_titles.clear()
        t0 = time.perf_counter()
        idle_payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)
        idle_elapsed_ms = (time.perf_counter() - t0) * 1000

        # Constant 3 queries: 1 page-1 LIMIT batch + 1 indexed non-terminal query + 1 id IN hydration
        # A full-history scan of 2,006 rows at 250/batch would take >= 9 queries.
        assert len(executed_queries) == 3, (
            f"Expected constant 3 request_audit queries with 2,000 terminal rows, "
            f"got {len(executed_queries)}: {[q[0] for q in executed_queries]}"
        )
        older_titles = {
            "Active Pinned Movie",
            "Active Watchlisted Movie",
            "Active Older Movie 3",
            "Active Older Movie 4",
            "Completed Older Show",
        }
        assert older_titles.isdisjoint(matched_queue_titles), (
            f"Expected idle poll to skip older_non_terminal_audits, checked: "
            f"{older_titles & matched_queue_titles}"
        )
        assert idle_elapsed_ms < 500, f"Idle page-1 poll took too long: {idle_elapsed_ms:.1f}ms"
        assert idle_payload["has_more"] is True

        idle_titles = [r["title"] for r in idle_payload["requests"]]
        idle_ids = {r["id"] for r in idle_payload["requests"]}
        assert idle_titles[0] == "Superseded Active Movie"
        assert idle_payload["requests"][0]["status"] == "cancelled"
        # Older active watchlist item is suppressed; truly new watchlist item appears
        assert "Active Watchlisted Movie" not in idle_titles
        assert "wl-rk-act-1" not in idle_ids
        assert "wl-rk-fresh-wl-2000" in idle_ids

        # Case 2: Active downloads present -> older active movie AND older completed show pin onto page 1
        current_downloads.extend(
            [
                {
                    "hash": "hash-pin-movie",
                    "name": "Active Pinned Movie",
                    "clean_title": "Active Pinned Movie",
                    "media_type": "movie",
                    "progress": 42.0,
                },
                {
                    "hash": "hash-pin-show",
                    "name": "Completed Older Show - S02E01",
                    "clean_title": "Completed Older Show",
                    "base_title": "Completed Older Show",
                    "media_type": "show",
                    "progress": 77.0,
                },
            ]
        )
        executed_queries.clear()
        active_payload = await requests_router.get_my_requests(limit=50, offset=0, user=perf_user)

        # Constant 4 queries: 3 base queries + 1 hydration query for the 2 pinned older rows
        assert len(executed_queries) == 4, (
            f"Expected constant 4 request_audit queries with 2 pinned older rows, "
            f"got {len(executed_queries)}: {[q[0] for q in executed_queries]}"
        )
        by_title = {r["title"]: r for r in active_payload["requests"]}
        assert "Active Pinned Movie" in by_title
        assert by_title["Active Pinned Movie"]["audit_id"] is not None
        assert by_title["Active Pinned Movie"]["status"] == "downloading"
        assert "Completed Older Show" in by_title
        assert by_title["Completed Older Show"]["audit_id"] is not None
        assert by_title["Completed Older Show"]["status"] == "downloading"
    finally:
        event.remove(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)


@pytest.mark.asyncio
async def test_ownership_watchlist_removal_and_cancel_use_filtered_and_batched_queries(
    perf_user: User, db: Session, monkeypatch
):
    """Verify is_library_item_research_allowed, remove_watchlist_request, and
    _cancel_matching_audits filter statuses in SQL, use composite indexes, and batch
    multi-title cancellations into one query.
    """
    from app import media_requests

    base_time = datetime(2025, 6, 1, tzinfo=UTC)
    for i in range(200):
        db.add(
            RequestAudit(
                user_id=perf_user.id,
                media_type="movie",
                title=f"Finished Archive {i:03d}",
                external_id=f"rk-done-{i:03d}",
                backend="pulsarr",
                result="completed" if i % 2 == 0 else "cancelled",
                created_at=base_time + timedelta(minutes=i),
            )
        )
    active_by_ext = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Indexed External Match",
        external_id="rk-ext-match",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=300),
    )
    cancelled_ext = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Cancelled External Film",
        external_id="rk-cancelled-ext",
        backend="pulsarr",
        result="cancelled",
        created_at=base_time + timedelta(minutes=301),
    )
    active_title_only = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Title Fallback Target",
        external_id="",
        backend="radarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=302),
    )
    cancel_a = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Batch Cancel Alpha",
        external_id="rk-cancel-a",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=303),
    )
    cancel_b = RequestAudit(
        user_id=perf_user.id,
        media_type="movie",
        title="Batch Cancel Beta",
        external_id="rk-cancel-b",
        backend="pulsarr",
        result="submitted",
        created_at=base_time + timedelta(minutes=304),
    )
    db.add_all([active_by_ext, cancelled_ext, active_title_only, cancel_a, cancel_b])
    db.commit()
    db.refresh(active_by_ext)
    db.refresh(cancelled_ext)
    db.refresh(active_title_only)
    db.refresh(cancel_a)
    db.refresh(cancel_b)

    class _DummyClient:
        async def get_user_tag_ids(self, _username: str) -> set[int]:
            return set()

    executed_queries: list[str] = []

    def _on_before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        if "request_audit" in statement.lower():
            executed_queries.append(statement)

    event.listen(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)
    try:
        # 1. is_library_item_research_allowed matches by external_id without scanning all titles
        executed_queries.clear()
        allowed_ext = await media_requests.is_library_item_research_allowed(
            user=perf_user,
            session=db,
            client=_DummyClient(),
            library_item={"id": 9999, "monitored": False, "hasFile": True, "tags": []},
            resolved_type="movie",
            item_title="Indexed External Match",
            rating_key="rk-ext-match",
        )
        assert allowed_ext is True
        assert len(executed_queries) == 1
        assert "request_audit.external_id in (" in executed_queries[0].lower()
        assert "request_audit.result not in (" in executed_queries[0].lower()

        # Cancelled audit is NOT allowed
        executed_queries.clear()
        denied_cancelled = await media_requests.is_library_item_research_allowed(
            user=perf_user,
            session=db,
            client=_DummyClient(),
            library_item={"id": 8888, "monitored": False, "hasFile": True, "tags": []},
            resolved_type="movie",
            item_title="Cancelled External Film",
            rating_key="rk-cancelled-ext",
        )
        assert denied_cancelled is False

        # 2. remove_watchlist_request title fallback filters result IN (...) in SQL
        async def fake_remove_wl(_rk: str, _token: str):
            return True

        monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_wl)
        monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))

        executed_queries.clear()
        await media_requests.remove_watchlist_request(
            perf_user,
            db,
            rating_key="rk-missing-ext",
            plex_token="tok",
            title="Title Fallback Target",
            refresh_quota=False,
        )
        select_queries = [q.lower() for q in executed_queries if q.lstrip().lower().startswith("select")]
        assert len(select_queries) == 2
        assert "request_audit.external_id =" in select_queries[0]
        assert "request_audit.result in (" in select_queries[1]
        db.refresh(active_title_only)
        assert active_title_only.result == "cancelled"

        # 3. _cancel_matching_audits batches multiple titles into one SQL query filtering cancelled/rejected
        executed_queries.clear()
        requests_router._cancel_matching_audits(
            db,
            perf_user.id,
            ["Batch Cancel Alpha", "Batch Cancel Beta"],
        )
        db.commit()
        cancel_selects = [q.lower() for q in executed_queries if q.lstrip().lower().startswith("select")]
        assert len(cancel_selects) == 1
        assert "request_audit.result not in (" in cancel_selects[0]
        db.refresh(cancel_a)
        db.refresh(cancel_b)
        assert cancel_a.result == "cancelled"
        assert cancel_b.result == "cancelled"
    finally:
        event.remove(db_mod.engine, "before_cursor_execute", _on_before_cursor_execute)



