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
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlmodel import Session, SQLModel, col, desc, select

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
    payload = await requests_router.get_my_requests(limit=None, user=perf_user, session=db)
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
    payload = await requests_router.get_my_requests(limit=None, user=user, session=db)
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
    real_commit = db.commit

    def counting_commit():
        nonlocal commit_count
        commit_count += 1
        return real_commit()

    monkeypatch.setattr(db, "commit", counting_commit)

    payload = await requests_router.get_my_requests(limit=None, user=perf_user, session=db)

    assert len(payload["requests"]) == 20
    assert all(r["status"] == "completed" for r in payload["requests"])
    assert commit_count == 1, f"Expected exactly 1 commit for 20 completed rows, got {commit_count}"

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

    payload = await requests_router.get_my_requests(limit=None, user=perf_user, session=db)

    assert len(payload["requests"]) == 50
    assert all(r["plex_url"] for r in payload["requests"]), "All 50 completed items should resolve plex_url"
    assert max_in_flight <= 6, f"Expected <= 6 concurrent plex.search calls, observed {max_in_flight}"
    assert max_in_flight >= 2, "Expected concurrent Plex lookups within semaphore bound"


def test_get_my_requests_optional_limit_param(
    client: TestClient, perf_user: User, db: Session, monkeypatch
):
    """GET /api/requests/me?limit=N bounds RequestAudit reads while omitting limit returns all."""
    requests_router.build_availability_index.cache_clear()
    base_time = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for i in range(10):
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
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(perf_user.id))

    resp_all = client.get("/api/requests/me")
    assert resp_all.status_code == 200
    assert len(resp_all.json()["requests"]) == 10

    resp_limited = client.get("/api/requests/me?limit=3")
    assert resp_limited.status_code == 200
    limited_titles = [r["title"] for r in resp_limited.json()["requests"]]
    assert limited_titles == ["History Movie 09", "History Movie 08", "History Movie 07"]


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

    test_engine.dispose()
