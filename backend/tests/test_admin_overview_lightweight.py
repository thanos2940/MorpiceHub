"""Regression tests for lightweight GET /api/admin/overview counts and caching."""

from __future__ import annotations

import asyncio
import threading
import time
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, inspect, text
from sqlmodel import Session

from app.db import _ensure_missing_indexes, engine
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.downloads import (
    get_admin_stuck_downloads_summary,
    get_filtered_download_telemetry,
)
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import Escalation, EscalationStatus, User
from app.routers.status import get_arr_health_summary


def test_escalation_status_index_present_and_recreated_by_ensure_missing_indexes():
    # Dispose pooled connections so SQLite reloads its schema cache after fresh_database drop/create.
    engine.dispose()
    indexes = inspect(engine).get_indexes("escalations")
    status_indexes = [idx for idx in indexes if idx.get("column_names") == ["status"]]
    assert status_indexes, "Escalation.status should have an index"

    index_name = status_indexes[0]["name"]
    with engine.begin() as conn:
        conn.execute(text(f'DROP INDEX "{index_name}"'))

    engine.dispose()
    remaining = [
        idx for idx in inspect(engine).get_indexes("escalations")
        if idx.get("column_names") == ["status"]
    ]
    assert not remaining

    _ensure_missing_indexes()

    engine.dispose()
    recreated = [
        idx for idx in inspect(engine).get_indexes("escalations")
        if idx.get("column_names") == ["status"]
    ]
    assert recreated, "_ensure_missing_indexes should recreate ix_escalations_status"


def test_admin_overview_uses_sql_count_and_closes_session_before_upstream_awaits(
    as_owner: TestClient,
    db: Session,
    viewer: User,
    monkeypatch,
):
    db.add_all(
        [
            Escalation(user_id=viewer.id, summary="open one", status=EscalationStatus.OPEN),
            Escalation(user_id=viewer.id, summary="acknowledged one", status=EscalationStatus.ACKNOWLEDGED),
            Escalation(user_id=viewer.id, summary="resolved one", status=EscalationStatus.RESOLVED),
        ]
    )
    db.commit()

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    active_overview_sessions = 0
    sessions_during_upstream: list[int] = []
    real_session_cls = Session

    class _TrackingSession(real_session_cls):
        def __enter__(self):
            nonlocal active_overview_sessions
            active_overview_sessions += 1
            return super().__enter__()

        def __exit__(self, exc_type, exc_val, exc_tb):
            nonlocal active_overview_sessions
            try:
                return super().__exit__(exc_type, exc_val, exc_tb)
            finally:
                active_overview_sessions -= 1

    async def _probe_check():
        sessions_during_upstream.append(active_overview_sessions)
        return {}

    monkeypatch.setattr("app.services.admin_ops.Session", _TrackingSession)
    monkeypatch.setattr("app.routers.admin._probe_integrations", _probe_check)
    monkeypatch.setattr(
        "app.routers.admin.get_arr_health_summary",
        AsyncMock(return_value={"radarr": [], "sonarr": [], "degraded": {}}),
    )

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = as_owner.get("/api/admin/overview")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200
    data = resp.json()
    assert data["open_escalations"] == 1
    assert data["unresolved_escalations"] == 2

    escalation_queries = [q.lower() for q in executed_sql if "escalations" in q.lower()]
    assert len(escalation_queries) == 2
    assert all("count(" in q for q in escalation_queries)
    assert all("select escalations.id" not in q for q in escalation_queries)
    assert sessions_during_upstream == [0], "SQLite session must be closed before asyncio.gather"


def test_admin_overview_uses_cached_approval_stats_and_avoids_list_users(
    as_owner: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    get_mock = AsyncMock(return_value={"pending": 4, "approved": 11})
    list_users_mock = AsyncMock(side_effect=AssertionError("list_users must not be called"))
    all_pending_mock = AsyncMock(
        side_effect=AssertionError("get_all_pending_approvals must not be called")
    )

    monkeypatch.setattr(pulsarr, "get", get_mock)
    monkeypatch.setattr(pulsarr, "list_users", list_users_mock)
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", all_pending_mock)
    monkeypatch.setattr("app.routers.admin._probe_integrations", AsyncMock(return_value={}))
    monkeypatch.setattr(
        "app.routers.admin.get_arr_health_summary",
        AsyncMock(return_value={"radarr": [], "sonarr": [], "degraded": {}}),
    )

    first = as_owner.get("/api/admin/overview")
    second = as_owner.get("/api/admin/overview")

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["pending_approvals"] == 4
    assert second.json()["pending_approvals"] == 4
    assert get_mock.await_count == 1
    assert get_mock.await_args.args == ("/v1/approval/stats",)

    # Clearing approval caches (as approve/reject does) invalidates get_approval_stats.
    pulsarr._clear_approval_caches()
    third = as_owner.get("/api/admin/overview")
    assert third.status_code == 200
    assert third.json()["pending_approvals"] == 4
    assert get_mock.await_count == 2


def test_admin_overview_falls_back_to_all_pending_approvals_when_stats_lacks_count(
    as_owner: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    monkeypatch.setattr(pulsarr, "get_approval_stats", AsyncMock(return_value={"approved": 7}))
    fallback_mock = AsyncMock(return_value=[{"id": "1"}, {"id": "2"}])
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", fallback_mock)
    monkeypatch.setattr("app.routers.admin._probe_integrations", AsyncMock(return_value={}))
    monkeypatch.setattr(
        "app.routers.admin.get_arr_health_summary",
        AsyncMock(return_value={"radarr": [], "sonarr": [], "degraded": {}}),
    )

    resp = as_owner.get("/api/admin/overview")
    assert resp.status_code == 200
    assert resp.json()["pending_approvals"] == 2
    assert fallback_mock.await_count == 1


@pytest.mark.asyncio
async def test_lightweight_stuck_counter_fetches_only_queue_hashes_and_skips_tags(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    stuck_radarr_record = {
        "id": 10,
        "title": "Dune.Part.Two.2024.1080p.WEB-DL",
        "downloadId": "AAA111",
        "status": "completed",
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": "importBlocked",
        "statusMessages": [{"title": "Import", "messages": ["Not enough free space"]}],
        "movie": {"title": "Dune: Part Two", "year": 2024, "tags": [1]},
    }
    healthy_sonarr_record = {
        "id": 20,
        "title": "Severance.S02E01.1080p.WEB-DL",
        "downloadId": "BBB222",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "series": {"title": "Severance", "tags": [1]},
    }

    fail_unexpected = AsyncMock(side_effect=AssertionError("Should not be called"))
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[stuck_radarr_record]))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[healthy_sonarr_record]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_unexpected)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fail_unexpected)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fail_unexpected)
    monkeypatch.setattr(
        qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"})
    )

    request_qb_mock = AsyncMock(
        return_value=[
            {
                "hash": "aaa111",
                "name": "Dune.Part.Two.2024.1080p.WEB-DL",
                "state": "uploading",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 100,
            },
            {
                "hash": "bbb222",
                "name": "Severance.S02E01.1080p.WEB-DL",
                "state": "downloading",
                "progress": 0.45,
                "dlspeed": 5_000_000,
                "upspeed": 0,
            },
        ]
    )
    monkeypatch.setattr(qbittorrent, "request_qb", request_qb_mock)

    summary = await get_admin_stuck_downloads_summary()
    assert summary == {"stuck_count": 1, "needs_owner_count": 1, "degraded": {}}
    assert request_qb_mock.await_count == 1
    assert request_qb_mock.await_args.args == ("GET", "/api/v2/torrents/info")
    assert request_qb_mock.await_args.kwargs["params"] == {"hashes": "aaa111|bbb222"}


@pytest.mark.asyncio
async def test_lightweight_stuck_counter_hashless_record_falls_back_to_active_title_match(
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "")
    monkeypatch.setattr(qbittorrent, "_sid", None)

    hashless_record = {
        "id": 11,
        "title": "The.Matrix.1999.2160p.UHD.BluRay",
        "downloadId": "",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "movie": {"title": "The Matrix", "year": 1999, "tags": []},
    }

    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[hashless_record]))
    monkeypatch.setattr(
        qbittorrent,
        "get_all_torrents_summary",
        AsyncMock(side_effect=AssertionError("get_all_torrents_summary must not be called")),
    )
    monkeypatch.setattr(
        qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"})
    )

    request_qb_mock = AsyncMock(
        return_value=[
            {
                "hash": "deadbeef",
                "name": "The.Matrix.1999.2160p.UHD.BluRay",
                "state": "error",
                "progress": 0.1,
                "dlspeed": 0,
                "upspeed": 0,
            }
        ]
    )
    monkeypatch.setattr(qbittorrent, "request_qb", request_qb_mock)

    summary = await get_admin_stuck_downloads_summary()
    assert summary == {"stuck_count": 1, "needs_owner_count": 1, "degraded": {}}
    assert request_qb_mock.await_count == 5
    queried_filters = {call.kwargs["params"]["filter"] for call in request_qb_mock.await_args_list}
    assert queried_filters == {"downloading", "paused", "errored", "moving", "checking"}


@pytest.mark.asyncio
async def test_lightweight_stuck_counter_qbittorrent_only_mode(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "")
    monkeypatch.setattr(qbittorrent, "_sid", None)

    request_qb_mock = AsyncMock(
        return_value=[
            {
                "hash": "err1",
                "name": "Broken.Movie.2024.1080p",
                "state": "missingFiles",
                "progress": 0.2,
                "dlspeed": 0,
                "upspeed": 0,
            },
            {
                "hash": "ok1",
                "name": "Healthy.Movie.2024.1080p",
                "state": "downloading",
                "progress": 0.5,
                "dlspeed": 2_000_000,
                "upspeed": 0,
            },
        ]
    )
    monkeypatch.setattr(qbittorrent, "request_qb", request_qb_mock)

    summary = await get_admin_stuck_downloads_summary()
    assert summary == {"stuck_count": 1, "needs_owner_count": 1, "degraded": {}}
    assert request_qb_mock.await_count == 5
    queried_filters = {call.kwargs["params"]["filter"] for call in request_qb_mock.await_args_list}
    assert queried_filters == {"downloading", "paused", "errored", "moving", "checking"}


@pytest.mark.asyncio
async def test_lightweight_stuck_counter_preserves_stuck_count_when_qbittorrent_fails(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    stuck_radarr_record = {
        "id": 12,
        "title": "Oppenheimer.2023.1080p.WEB-DL",
        "downloadId": "CCC333",
        "status": "completed",
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": "importBlocked",
        "statusMessages": [{"title": "Import", "messages": ["Not enough free space"]}],
        "movie": {"title": "Oppenheimer", "year": 2023, "tags": []},
    }

    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[stuck_radarr_record]))
    monkeypatch.setattr(
        qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"})
    )
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "timed out")),
    )

    summary = await get_admin_stuck_downloads_summary()
    assert summary["stuck_count"] == 1
    assert "qbittorrent" in summary["degraded"]


@pytest.mark.asyncio
async def test_arr_get_health_is_cached_per_client(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    radarr_get = AsyncMock(
        return_value=[{"type": "warning", "message": "Radarr disk low", "source": "DiskCheck"}]
    )
    sonarr_get = AsyncMock(
        return_value=[{"type": "error", "message": "Sonarr indexer down", "source": "Indexer"}]
    )
    monkeypatch.setattr(radarr, "get", radarr_get)
    monkeypatch.setattr(sonarr, "get", sonarr_get)

    first = await get_arr_health_summary()
    second = await get_arr_health_summary()

    assert first == second
    assert first["radarr"][0]["message"] == "Radarr disk low"
    assert first["sonarr"][0]["message"] == "Sonarr indexer down"
    assert radarr_get.await_count == 1
    assert sonarr_get.await_count == 1


def test_admin_overview_offloads_disk_metrics_to_worker_thread(
    as_owner: TestClient,
    monkeypatch,
):
    loop_thread_ids: list[int] = []
    disk_thread_ids: list[int] = []

    async def _probe_record_thread():
        loop_thread_ids.append(threading.get_ident())
        return {}

    def _disk_record_thread():
        disk_thread_ids.append(threading.get_ident())
        return [{"path": "/", "total_gb": 500.0, "used_gb": 200.0, "free_gb": 300.0, "warn_gb": 50.0, "recover_gb": 75.0, "low": False}]

    monkeypatch.setattr("app.routers.admin._probe_integrations", _probe_record_thread)
    monkeypatch.setattr(
        "app.routers.admin.get_arr_health_summary",
        AsyncMock(return_value={"radarr": [], "sonarr": [], "degraded": {}}),
    )
    monkeypatch.setattr("app.routers.status.get_disk_metrics", _disk_record_thread)

    resp = as_owner.get("/api/admin/overview")
    assert resp.status_code == 200
    assert len(loop_thread_ids) == 1
    assert len(disk_thread_ids) == 1
    assert disk_thread_ids[0] != loop_thread_ids[0], "get_disk_metrics must run off the event loop"
    assert len(resp.json()["disks"]) == 1


@pytest.mark.asyncio
async def test_lightweight_overview_reduces_upstream_calls_and_latency(
    owner: User,
    monkeypatch,
):
    """Compare full-payload overview path vs lightweight count path on two consecutive polls."""
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    seeding_torrents = [
        {
            "hash": f"seed{i:04d}",
            "name": f"Seeding.Movie.{i}.2024.1080p.WEB-DL",
            "state": "stalledUP",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 0,
        }
        for i in range(400)
    ]
    stuck_torrent = {
        "hash": "stuck0001",
        "name": "Stuck.Movie.2024.1080p.WEB-DL",
        "state": "uploading",
        "progress": 1.0,
        "dlspeed": 0,
        "upspeed": 0,
    }
    radarr_queue = [
        {
            "id": 1,
            "title": "Stuck.Movie.2024.1080p.WEB-DL",
            "downloadId": "STUCK0001",
            "status": "completed",
            "trackedDownloadStatus": "warning",
            "trackedDownloadState": "importBlocked",
            "statusMessages": [{"title": "Import", "messages": ["Not enough free space"]}],
            "movie": {"title": "Stuck Movie", "year": 2024, "tags": [1]},
        }
    ]

    full_calls = 0

    async def _full_pulsarr_requests(status=None):
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.015)
        return [{"id": "1", "userId": "7", "status": "pending", "title": "Movie A"}]

    async def _full_pulsarr_users():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.015)
        return [{"id": "7", "username": "nikos"}]

    async def _full_tags(_username):
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.01)
        return {1}

    async def _full_radarr_queue():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.01)
        return radarr_queue

    async def _full_sonarr_queue():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.01)
        return []

    async def _full_transfer():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.005)
        return {"connection_status": "connected"}

    async def _full_all_torrents():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.025)
        return [qbittorrent._parse_torrent(t) for t in (*seeding_torrents, stuck_torrent)]

    async def _full_health():
        nonlocal full_calls
        full_calls += 1
        await asyncio.sleep(0.015)
        return []

    monkeypatch.setattr(pulsarr, "get_approval_requests", _full_pulsarr_requests)
    monkeypatch.setattr(pulsarr, "list_users", _full_pulsarr_users)
    monkeypatch.setattr(radarr, "get_user_tag_ids", _full_tags)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", _full_tags)
    monkeypatch.setattr(radarr, "get_queue", _full_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", _full_sonarr_queue)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", _full_transfer)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", _full_all_torrents)
    monkeypatch.setattr(radarr, "get_health", _full_health)
    monkeypatch.setattr(sonarr, "get_health", _full_health)

    # Measure old-style uncached full-payload path across 2 polls.
    t0 = time.perf_counter()
    for _ in range(2):
        approvals, telemetry, health = await asyncio.gather(
            pulsarr.get_all_pending_approvals(),
            get_filtered_download_telemetry(owner),
            get_arr_health_summary(),
        )
        assert len(approvals) == 1
        assert telemetry["stuck_count"] == 1
        assert health["radarr"] == []
    full_elapsed = time.perf_counter() - t0

    # Now measure new lightweight cached path across 2 polls.
    light_calls = 0

    async def _light_pulsarr_get(path, **_kwargs):
        nonlocal light_calls
        light_calls += 1
        await asyncio.sleep(0.005)
        assert path == "/v1/approval/stats"
        return {"pending": 1}

    async def _light_radarr_get(path, **_kwargs):
        nonlocal light_calls
        light_calls += 1
        await asyncio.sleep(0.01)
        if path == "/api/v3/health":
            return []
        return {"records": radarr_queue}

    async def _light_sonarr_get(path, **_kwargs):
        nonlocal light_calls
        light_calls += 1
        await asyncio.sleep(0.01)
        if path == "/api/v3/health":
            return []
        return {"records": []}

    async def _light_qb_request(_method, path, *, params=None, **_kwargs):
        nonlocal light_calls
        light_calls += 1
        await asyncio.sleep(0.005)
        if path == "/api/v2/transfer/info":
            return {"connection_status": "connected"}
        assert params == {"hashes": "stuck0001"}
        return [stuck_torrent]

    # Restore real cached methods for the lightweight measurement.
    monkeypatch.undo()
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(pulsarr, "get", _light_pulsarr_get)
    monkeypatch.setattr(radarr, "get", _light_radarr_get)
    monkeypatch.setattr(sonarr, "get", _light_sonarr_get)
    monkeypatch.setattr(qbittorrent, "request_qb", _light_qb_request)

    t1 = time.perf_counter()
    for _ in range(2):
        stats, stuck, health = await asyncio.gather(
            pulsarr.get_approval_stats(),
            get_admin_stuck_downloads_summary(),
            get_arr_health_summary(),
        )
        assert stats["pending"] == 1
        assert stuck["stuck_count"] == 1
        assert health["radarr"] == []
    light_elapsed = time.perf_counter() - t1

    # Old path made 20 calls across 2 polls; new path makes 7 calls on poll 1 and 0 on poll 2.
    assert light_calls < full_calls
    assert light_calls == 7
    assert light_elapsed < full_elapsed


def test_admin_attention_requires_authentication(client: TestClient):
    assert client.get("/api/admin/attention").status_code == 401


def test_admin_attention_requires_admin_role(as_viewer: TestClient):
    assert as_viewer.get("/api/admin/attention").status_code == 403


def test_admin_attention_returns_counts_and_closes_session_before_pulsarr(
    as_owner: TestClient,
    db: Session,
    viewer: User,
    monkeypatch,
):
    db.add_all(
        [
            Escalation(user_id=viewer.id, summary="open one", status=EscalationStatus.OPEN),
            Escalation(user_id=viewer.id, summary="open two", status=EscalationStatus.OPEN),
            Escalation(
                user_id=viewer.id,
                summary="acknowledged one",
                status=EscalationStatus.ACKNOWLEDGED,
            ),
            Escalation(user_id=viewer.id, summary="resolved one", status=EscalationStatus.RESOLVED),
        ]
    )
    db.commit()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    active_sessions = 0
    sessions_during_pulsarr: list[int] = []
    real_session_cls = Session

    class _TrackingSession(real_session_cls):
        def __enter__(self):
            nonlocal active_sessions
            active_sessions += 1
            return super().__enter__()

        def __exit__(self, exc_type, exc_val, exc_tb):
            nonlocal active_sessions
            try:
                return super().__exit__(exc_type, exc_val, exc_tb)
            finally:
                active_sessions -= 1

    async def _pulsarr_get(path, **_kwargs):
        sessions_during_pulsarr.append(active_sessions)
        assert path == "/v1/approval/stats"
        return {"pending": 3, "approved": 9}

    monkeypatch.setattr("app.services.admin_ops.Session", _TrackingSession)
    monkeypatch.setattr(pulsarr, "get", _pulsarr_get)

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = as_owner.get("/api/admin/attention")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200
    assert resp.json() == {"open_escalations": 2, "pending_approvals": 3}

    escalation_queries = [q.lower() for q in executed_sql if "escalations" in q.lower()]
    assert len(escalation_queries) == 1
    assert "count(" in escalation_queries[0]
    assert "select escalations.id" not in escalation_queries[0]
    assert sessions_during_pulsarr == [0], "SQLite session must be closed before awaiting Pulsarr"


def test_admin_attention_skips_unconfigured_or_maintenance_and_degrades_on_error(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    from app.integrations.base import set_service_maintenance

    # 1. Unconfigured Pulsarr -> skips Pulsarr and returns 0.
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    fail_pulsarr = AsyncMock(side_effect=AssertionError("Pulsarr must not be called"))
    monkeypatch.setattr(pulsarr, "get_approval_stats", fail_pulsarr)

    resp = as_owner.get("/api/admin/attention")
    assert resp.status_code == 200
    assert resp.json() == {"open_escalations": 0, "pending_approvals": 0}
    assert fail_pulsarr.await_count == 0

    # 2. Maintenance mode -> skips Pulsarr, reports maintenance metadata, and emits no warning logs.
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    set_service_maintenance("pulsarr", True)
    try:
        caplog.clear()
        with caplog.at_level("WARNING", logger="app.services.admin_ops"):
            resp = as_owner.get("/api/admin/attention")
        assert resp.status_code == 200
        assert resp.json() == {
            "open_escalations": 0,
            "pending_approvals": 0,
            "maintenance": ["pulsarr"],
        }
        assert fail_pulsarr.await_count == 0
        assert not [r for r in caplog.records if r.levelname == "WARNING"]
    finally:
        set_service_maintenance("pulsarr", False)

    # 3. Upstream error -> degrades safely to 0 with sanitized degraded metadata and warning.
    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(
            side_effect=IntegrationError(
                "pulsarr",
                "GET http://pulsarr.test:3003/v1/approval/stats?apikey=supersecret123 failed",
            )
        ),
    )
    caplog.clear()
    with caplog.at_level("WARNING", logger="app.services.admin_ops"):
        resp = as_owner.get("/api/admin/attention")
    assert resp.status_code == 200
    body = resp.json()
    assert body["open_escalations"] == 0
    assert body["pending_approvals"] == 0
    assert "pulsarr" in body["degraded"]
    assert "supersecret123" not in body["degraded"]["pulsarr"]
    warnings = [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]
    assert warnings, "Expected a sanitized warning log when Pulsarr fails"
    assert "supersecret123" not in warnings[0]


def test_admin_attention_triggers_zero_heavy_overview_probes(
    as_owner: TestClient,
    monkeypatch,
):
    from app.integrations.tautulli import tautulli

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(pulsarr, "get_approval_stats", AsyncMock(return_value={"pending": 1}))

    probe_mock = AsyncMock(side_effect=AssertionError("_probe_integrations must not be called"))
    downloads_mock = AsyncMock(
        side_effect=AssertionError("get_admin_stuck_downloads_summary must not be called")
    )
    tautulli_mock = AsyncMock(side_effect=AssertionError("tautulli.get_activity must not be called"))
    arr_health_mock = AsyncMock(
        side_effect=AssertionError("get_arr_health_summary must not be called")
    )
    disk_calls = 0

    def _fail_disks():
        nonlocal disk_calls
        disk_calls += 1
        raise AssertionError("get_disk_metrics must not be called")

    monkeypatch.setattr("app.routers.status._probe_integrations", probe_mock)
    monkeypatch.setattr("app.routers.admin._probe_integrations", probe_mock)
    monkeypatch.setattr(
        "app.integrations.downloads.get_admin_stuck_downloads_summary",
        downloads_mock,
    )
    monkeypatch.setattr(tautulli, "get_activity", tautulli_mock)
    monkeypatch.setattr("app.routers.status.get_arr_health_summary", arr_health_mock)
    monkeypatch.setattr("app.routers.admin.get_arr_health_summary", arr_health_mock)
    monkeypatch.setattr("app.routers.status.get_disk_metrics", _fail_disks)

    resp = as_owner.get("/api/admin/attention")
    assert resp.status_code == 200
    assert resp.json() == {"open_escalations": 0, "pending_approvals": 1}
    assert probe_mock.await_count == 0
    assert downloads_mock.await_count == 0
    assert tautulli_mock.await_count == 0
    assert arr_health_mock.await_count == 0
    assert disk_calls == 0


def test_admin_summary_requires_admin(as_viewer: TestClient):
    resp = as_viewer.get("/api/admin/summary")
    assert resp.status_code == 403


def test_admin_summary_skips_health_probes_disks_and_unresolved_count_and_closes_session(
    as_owner: TestClient,
    db: Session,
    viewer: User,
    monkeypatch,
):
    from app.integrations.base import set_service_maintenance
    from app.integrations.tautulli import tautulli
    from app.routers.status import INTEGRATION_CLIENTS

    db.add_all(
        [
            Escalation(user_id=viewer.id, summary="open one", status=EscalationStatus.OPEN),
            Escalation(
                user_id=viewer.id,
                summary="acknowledged one",
                status=EscalationStatus.ACKNOWLEDGED,
            ),
            Escalation(user_id=viewer.id, summary="resolved one", status=EscalationStatus.RESOLVED),
        ]
    )
    db.commit()

    set_service_maintenance("radarr", True, session=db)

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    active_sessions = 0
    sessions_during_upstream: list[int] = []
    real_session_cls = Session

    class _TrackingSession(real_session_cls):
        def __enter__(self):
            nonlocal active_sessions
            active_sessions += 1
            return super().__enter__()

        def __exit__(self, exc_type, exc_val, exc_tb):
            nonlocal active_sessions
            try:
                return super().__exit__(exc_type, exc_val, exc_tb)
            finally:
                active_sessions -= 1

    async def _pulsarr_stats():
        sessions_during_upstream.append(active_sessions)
        return {"pending": 3}

    async def _downloads_summary():
        sessions_during_upstream.append(active_sessions)
        return {"stuck_count": 2, "needs_owner_count": 1, "degraded": {}}

    async def _tautulli_activity():
        sessions_during_upstream.append(active_sessions)
        return {"sessions": [{"session_id": "s1"}, {"session_id": "s2"}]}

    probe_mock = AsyncMock(side_effect=AssertionError("_probe_integrations must not be called"))
    arr_health_mock = AsyncMock(
        side_effect=AssertionError("get_arr_health_summary must not be called")
    )
    disk_calls = 0

    def _fail_disks():
        nonlocal disk_calls
        disk_calls += 1
        raise AssertionError("get_disk_metrics must not be called")

    monkeypatch.setattr("app.services.admin_ops.Session", _TrackingSession)
    monkeypatch.setattr(pulsarr, "get_approval_stats", _pulsarr_stats)
    monkeypatch.setattr(
        "app.integrations.downloads.get_admin_stuck_downloads_summary",
        _downloads_summary,
    )
    monkeypatch.setattr(tautulli, "get_activity", _tautulli_activity)
    monkeypatch.setattr("app.routers.status._probe_integrations", probe_mock)
    monkeypatch.setattr("app.routers.admin._probe_integrations", probe_mock)
    monkeypatch.setattr("app.routers.status.get_arr_health_summary", arr_health_mock)
    monkeypatch.setattr("app.routers.admin.get_arr_health_summary", arr_health_mock)
    monkeypatch.setattr("app.routers.status.get_disk_metrics", _fail_disks)

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = as_owner.get("/api/admin/summary")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200
    data = resp.json()
    assert set(data.keys()) == {
        "open_escalations",
        "pending_approvals",
        "stuck_downloads",
        "active_streams",
        "degraded",
        "maintenance",
    }
    assert data["open_escalations"] == 1
    assert data["pending_approvals"] == 3
    assert data["stuck_downloads"] == 2
    assert data["active_streams"] == 2
    assert data["degraded"] == {}
    assert set(data["maintenance"].keys()) == set(INTEGRATION_CLIENTS.keys())
    assert data["maintenance"]["radarr"] is True
    assert data["maintenance"]["sonarr"] is False

    escalation_queries = [q.lower() for q in executed_sql if "escalations" in q.lower()]
    assert len(escalation_queries) == 1, "summary must run only 1 COUNT(*) query (skip unresolved_escalations)"
    assert "count(" in escalation_queries[0]
    assert sessions_during_upstream == [0, 0, 0], "SQLite session must close before upstream awaits"
    assert probe_mock.await_count == 0
    assert arr_health_mock.await_count == 0
    assert disk_calls == 0


def test_admin_summary_skips_maintenance_services_and_reports_degraded_keys(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    from app.integrations.base import set_service_maintenance
    from app.integrations.tautulli import tautulli

    set_service_maintenance("pulsarr", True, session=db)
    set_service_maintenance("tautulli", True, session=db)

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    pulsarr_mock = AsyncMock(side_effect=AssertionError("pulsarr should be skipped in maintenance"))
    tautulli_mock = AsyncMock(side_effect=AssertionError("tautulli should be skipped in maintenance"))
    monkeypatch.setattr(pulsarr, "get_approval_stats", pulsarr_mock)
    monkeypatch.setattr(tautulli, "get_activity", tautulli_mock)
    monkeypatch.setattr(
        "app.integrations.downloads.get_admin_stuck_downloads_summary",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "qBittorrent unreachable")),
    )

    resp = as_owner.get("/api/admin/summary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["pending_approvals"] == 0
    assert data["active_streams"] == 0
    assert data["maintenance"]["pulsarr"] is True
    assert data["maintenance"]["tautulli"] is True
    assert "qbittorrent" in data["degraded"]
    assert pulsarr_mock.await_count == 0
    assert tautulli_mock.await_count == 0


