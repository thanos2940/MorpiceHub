"""Unit, regression, and benchmark tests for batched cancel deletes and parallel lookups."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, User
from app.routers import requests as requests_router
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture
def cancel_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-cancel-batch-user",
        plex_user_id="9901",
        username="batchuser",
        locale="en",
        pulsarr_user_id="pul-9901",
        plex_token_encrypted=encrypt_token("batch-plex-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _make_sonarr_season_pack(
    count: int = 24,
    *,
    stuck_indices: set[int] | None = None,
    download_id: str | None = "season-pack-hash-01",
    series_title: str = "Severance",
    tags: list[int] | None = None,
) -> list[dict[str, Any]]:
    stuck = stuck_indices or set()
    tag_list = tags if tags is not None else [42]
    records: list[dict[str, Any]] = []
    for idx in range(1, count + 1):
        rec: dict[str, Any] = {
            "id": 1000 + idx,
            "title": f"{series_title}.S02E{idx:02d}.1080p",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "series": {"id": 77, "title": series_title, "tags": tag_list},
            "episode": {"id": 5000 + idx, "seasonNumber": 2, "episodeNumber": idx},
        }
        if download_id is not None:
            rec["downloadId"] = download_id
        if idx in stuck:
            rec["trackedDownloadStatus"] = "warning"
            rec["trackedDownloadState"] = "importBlocked"
            rec["statusMessages"] = [{"title": "Import failed", "messages": ["No files found"]}]
        records.append(rec)
    return records


# ---------------------------------------------------------------------------
# ArrClient.delete_queue_items unit tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_arr_delete_queue_items_bulk_endpoint_and_single_cache_clear(monkeypatch):
    """delete_queue_items sends one DELETE /api/v3/queue/bulk and clears get_queue cache once."""
    requests_made: list[tuple[str, str, dict | None, Any]] = []
    cache_clears = 0

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        requests_made.append((method, path, params, json))
        return None

    def count_cache_clear():
        nonlocal cache_clears
        cache_clears += 1

    monkeypatch.setattr(sonarr, "request", fake_request)
    monkeypatch.setattr(type(sonarr).get_queue, "cache_clear", count_cache_clear)

    ok = await sonarr.delete_queue_items(
        [101, 102, 102, 103], remove_from_client=True, blocklist=True
    )
    assert ok is True
    assert requests_made == [
        (
            "DELETE",
            "/api/v3/queue/bulk",
            {"removeFromClient": "true", "blocklist": "true"},
            {"ids": [101, 102, 103]},
        )
    ]
    assert cache_clears == 1

    # Empty input is a no-op with zero requests and zero cache clears
    ok_empty = await sonarr.delete_queue_items([])
    assert ok_empty is True
    assert len(requests_made) == 1
    assert cache_clears == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [404, 405])
async def test_arr_delete_queue_items_falls_back_on_404_or_405(monkeypatch, status_code: int):
    """HTTP 404/405 from /api/v3/queue/bulk falls back to bounded parallel single-item deletes."""
    bulk_calls = 0
    single_calls: list[tuple[str, dict | None]] = []
    in_flight = 0
    max_in_flight = 0

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        nonlocal bulk_calls, in_flight, max_in_flight
        if path == "/api/v3/queue/bulk":
            bulk_calls += 1
            raise IntegrationError("sonarr", f"HTTP {status_code}", status_code=status_code)
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.02)
        in_flight -= 1
        single_calls.append((path, params))
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    ids = list(range(1, 11))
    ok = await sonarr.delete_queue_items(ids, remove_from_client=True, blocklist=True)
    assert ok is True
    assert bulk_calls == 1
    assert len(single_calls) == 10
    assert sorted(path for path, _ in single_calls) == sorted(
        f"/api/v3/queue/{qid}" for qid in ids
    )
    assert all(
        params == {"removeFromClient": "true", "blocklist": "true"}
        for _, params in single_calls
    )
    # Bounded parallelism: concurrent (> 1) and capped at ARR_QUEUE_DELETE_CONCURRENCY (5)
    assert 2 <= max_in_flight <= 5


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: IntegrationError("sonarr", "HTTP 500", status_code=500),
        lambda: ServiceMaintenanceError("sonarr"),
        lambda: CircuitBreakerOpenError("sonarr", retry_after=30),
    ],
)
async def test_arr_delete_queue_items_propagates_non_fallback_errors(monkeypatch, exc_factory):
    """Non-404/405 IntegrationErrors propagate directly without falling back."""
    called_single = False

    async def fake_request(method: str, path: str, **_kwargs):
        nonlocal called_single
        if path == "/api/v3/queue/bulk":
            raise exc_factory()
        called_single = True
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)
    with pytest.raises(IntegrationError):
        await sonarr.delete_queue_items([1, 2, 3])
    assert called_single is False


@pytest.mark.asyncio
async def test_arr_delete_queue_items_fallback_reports_items_removed_before_a_failure(monkeypatch):
    """Without a bulk endpoint, a later failure must not hide items already deleted."""

    async def fake_request(method: str, path: str, **_kwargs):
        if path == "/api/v3/queue/bulk":
            raise IntegrationError("sonarr", "HTTP 404", status_code=404)
        if path.endswith("/2"):
            raise IntegrationError("sonarr", "HTTP 503", status_code=503)
        return None

    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test")
    monkeypatch.setattr(sonarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "request", fake_request)

    records = [{"id": i, "trackedDownloadState": "downloading"} for i in (1, 2, 3)]
    deleted, errors, _ = await requests_router._delete_arr_queue_records(sonarr, records)

    assert [rec["id"] for rec in deleted] == [1, 3]
    assert len(errors) == 1


@pytest.mark.asyncio
async def test_arr_delete_queue_items_respects_monkeypatched_delete_queue_item(monkeypatch):
    """When tests override delete_queue_item, delete_queue_items delegates to it."""
    deleted: list[tuple[int, bool, bool]] = []

    async def fake_delete_one(qid: int, remove_from_client: bool = True, blocklist: bool = False):
        deleted.append((qid, remove_from_client, blocklist))
        return True

    async def fail_if_bulk(*_args, **_kwargs):
        raise AssertionError("Should not call raw request when delete_queue_item is overridden")

    monkeypatch.setattr(sonarr, "request", fail_if_bulk)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_delete_one)

    ok = await sonarr.delete_queue_items([10, 20], remove_from_client=True, blocklist=True)
    assert ok is True
    assert sorted(deleted) == [(10, True, True), (20, True, True)]


# ---------------------------------------------------------------------------
# QBittorrentClient.delete_torrents unit tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_qbittorrent_delete_torrents_single_post_and_single_cache_clear(monkeypatch):
    """delete_torrents normalizes hashes, sends one pipe-separated POST, and clears caches once."""
    posts: list[tuple[str, str, dict | None]] = []
    cache_clears = 0

    async def fake_request_qb(method: str, path: str, *, data=None, **_kwargs):
        posts.append((method, path, data))
        return None

    def count_cache_clear():
        nonlocal cache_clears
        cache_clears += 1

    monkeypatch.setattr(qbittorrent, "request_qb", fake_request_qb)
    monkeypatch.setattr(qbittorrent, "_clear_torrent_caches", count_cache_clear)

    ok = await qbittorrent.delete_torrents(
        ["  HASH_B  ", "hash_a", "HASH_A", "", "hash_c"], delete_files=True
    )
    assert ok is True
    assert posts == [
        (
            "POST",
            "/api/v2/torrents/delete",
            {"hashes": "hash_a|hash_b|hash_c", "deleteFiles": "true"},
        )
    ]
    assert cache_clears == 1

    assert await qbittorrent.delete_torrents(["", "   "]) is False
    assert len(posts) == 1
    assert cache_clears == 1


# ---------------------------------------------------------------------------
# Cancel branches: 24-episode season pack, partitioning, auth, partial failure
# ---------------------------------------------------------------------------


def test_cancel_24_episode_season_pack_all_branches_bulk_and_partitioned(
    client: TestClient, cancel_user: User, db: Session, monkeypatch
):
    """24-episode season pack with mixed stuck/healthy records issues at most 2 Arr bulk deletes
    across audit, watchlist, dl-synth-*, and dl-<hash> branches, and 1 qBittorrent bulk delete."""
    from app.integrations.plex_discover import plex_discover

    async def fake_remove_watchlist(_rk: str, _token: str):
        return True

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)

    sonarr_bulk_calls: list[tuple[dict | None, Any]] = []
    qb_delete_calls: list[dict | None] = []

    stuck_indices = {3, 7, 15, 22}
    records_with_hash = _make_sonarr_season_pack(
        24, stuck_indices=stuck_indices, download_id="hash-sev-pack"
    )
    records_hashless = _make_sonarr_season_pack(
        24, stuck_indices=stuck_indices, download_id=None
    )
    active_sonarr_records = records_with_hash

    async def fake_sonarr_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        assert method == "DELETE"
        assert path == "/api/v3/queue/bulk"
        sonarr_bulk_calls.append((params, json))
        return None

    async def fake_qb_request(method: str, path: str, *, data=None, **_kwargs):
        assert method == "POST"
        assert path == "/api/v2/torrents/delete"
        qb_delete_calls.append(data)
        return None

    async def fake_sonarr_tags(_u: str):
        return {42}

    async def fake_sonarr_queue():
        return list(active_sonarr_records)

    async def fake_radarr_tags(_u: str):
        return set()

    async def fake_radarr_queue():
        return []

    async def fake_dl_telemetry(_u, include_queue_records: bool = False):
        if include_queue_records:
            return {
                "available": True,
                "downloads": [
                    {
                        "name": "Severance - Season 2",
                        "clean_title": "Severance",
                        "title": "Severance",
                        "media_type": "show",
                        "season": 2,
                        "hash": "",
                        "_arr_records": list(records_hashless),
                    }
                ],
            }
        # 1 hash already removed by Arr + 4 lingering torrents
        return {
            "available": True,
            "downloads": [
                {"hash": "hash-sev-pack", "clean_title": "Severance", "name": "Severance.S02"},
                {"hash": "lingering-1", "clean_title": "Severance", "name": "Severance.S02.Extra1"},
                {"hash": "lingering-2", "clean_title": "Severance", "name": "Severance.S02.Extra2"},
                {"hash": "lingering-3", "clean_title": "Severance", "name": "Severance.S02.Extra3"},
                {"hash": "lingering-4", "clean_title": "Severance", "name": "Severance.S02.Extra4"},
            ],
        }

    async def fake_watchlist(_token: str, *, limit: int = 50):
        return [{"rating_key": "rk-sev-wl", "title": "Severance", "media_type": "show"}]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "request", fake_sonarr_request)
    monkeypatch.setattr(qbittorrent, "request_qb", fake_qb_request)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl_telemetry)

    client.cookies.set(COOKIE_NAME, issue_session(cancel_user.id))

    expected_stuck_ids = sorted(1000 + i for i in stuck_indices)
    expected_healthy_ids = sorted(1000 + i for i in range(1, 25) if i not in stuck_indices)

    def _assert_two_partitioned_bulk_calls():
        assert len(sonarr_bulk_calls) == 2
        by_blocklist = {params["blocklist"]: sorted(body["ids"]) for params, body in sonarr_bulk_calls}
        assert by_blocklist["true"] == expected_stuck_ids
        assert by_blocklist["false"] == expected_healthy_ids

    # 1. Audit cancel branch
    audit = RequestAudit(
        user_id=cancel_user.id,
        media_type="show",
        title="Severance",
        external_id="rk-sev-audit",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    _assert_two_partitioned_bulk_calls()
    # 1 qBittorrent bulk delete with only the 4 lingering hashes (hash-sev-pack excluded)
    assert qb_delete_calls == [
        {
            "hashes": "lingering-1|lingering-2|lingering-3|lingering-4",
            "deleteFiles": "true",
        }
    ]

    # 2. Watchlist (wl-*) cancel branch
    sonarr_bulk_calls.clear()
    qb_delete_calls.clear()
    resp = client.post("/api/requests/wl-rk-sev-wl/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    _assert_two_partitioned_bulk_calls()
    assert len(qb_delete_calls) == 1

    # 3. Synthetic hashless (dl-synth-*) cancel branch
    sonarr_bulk_calls.clear()
    synth_id = requests_router._synthetic_download_id_for_item(
        {
            "name": "Severance - Season 2",
            "clean_title": "Severance",
            "title": "Severance",
            "media_type": "show",
            "season": 2,
        }
    )
    resp = client.post(f"/api/requests/{synth_id}/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    _assert_two_partitioned_bulk_calls()

    # 4. Direct hash (dl-<hash>) cancel branch
    sonarr_bulk_calls.clear()
    resp = client.post("/api/requests/dl-hash-sev-pack/cancel")
    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    _assert_two_partitioned_bulk_calls()


def test_dl_hash_forbidden_before_any_bulk_delete_executes(
    client: TestClient, cancel_user: User, monkeypatch
):
    """Non-admin attempting to cancel another user's dl-<hash> gets 403 before any delete runs."""
    delete_called = False

    async def fake_sonarr_request(*_args, **_kwargs):
        nonlocal delete_called
        delete_called = True
        return None

    async def fake_tags(_u: str):
        return {42}

    async def fake_queue():
        # Owned by tag 99, not 42
        return _make_sonarr_season_pack(6, download_id="other-user-hash", tags=[99])

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr(sonarr, "request", fake_sonarr_request)

    client.cookies.set(COOKIE_NAME, issue_session(cancel_user.id))
    resp = client.post("/api/requests/dl-other-user-hash/cancel")
    assert resp.status_code == 403
    assert resp.json()["error_code"] == "cancel_forbidden"
    assert delete_called is False


@pytest.mark.asyncio
async def test_teardown_preserves_partial_failure_and_failed_services(
    cancel_user: User, monkeypatch
):
    """If Sonarr bulk delete fails while Radarr succeeds, partial_failure metadata is preserved."""
    radarr_deleted = False

    async def fake_radarr_request(method: str, path: str, **_kwargs):
        nonlocal radarr_deleted
        radarr_deleted = True
        return None

    async def failing_sonarr_request(method: str, path: str, **_kwargs):
        raise IntegrationError("sonarr", "HTTP 500", status_code=500)

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "request", fake_radarr_request)
    monkeypatch.setattr(sonarr, "request", failing_sonarr_request)

    teardown = await requests_router._teardown_user_downloads(
        user=cancel_user,
        title="Severance",
        prematched_radarr=[
            {"id": 1, "downloadId": "radarr-h1", "movie": {"title": "Severance", "tags": [42]}}
        ],
        prematched_sonarr=_make_sonarr_season_pack(5, download_id="sonarr-h1"),
        prematched_failures=[],
    )
    assert radarr_deleted is True
    assert teardown["removed_arr"] == 1
    assert teardown["failed_services"] == ["sonarr"]

    resp_body = requests_router._build_cancel_response(
        request_id="123", failed_services=teardown["failed_services"]
    )
    assert resp_body["partial_failure"] is True
    assert resp_body["failed_services"] == ["sonarr"]


# ---------------------------------------------------------------------------
# Benchmark & concurrency regression tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_benchmark_24_episode_cancel_wall_clock_and_request_count(
    cancel_user: User, monkeypatch
):
    """Benchmark: 24-episode season pack + 3 lingering torrents with 25ms simulated upstream latency.

    Old serial design:
      - 4 serial Arr lookups (radarr tags/queue + sonarr tags/queue) = 4 * 25ms = 100ms
      - 24 serial Sonarr DELETEs = 24 * 25ms = 600ms
      - 3 serial qBittorrent POSTs = 3 * 25ms = 75ms
      - Total serial baseline: 31 upstream HTTP calls, >= 775ms wall-clock.

    New batched & parallelized design:
      - 1 concurrent Arr lookup wave (~25ms)
      - 1 Sonarr bulk DELETE (~25ms)
      - 1 qBittorrent bulk POST (~25ms)
      - Total: <= 2 Arr bulk deletes + 1 qBittorrent bulk delete, < 250ms wall-clock.
    """
    latency = 0.025
    arr_delete_http_calls = 0
    qb_delete_http_calls = 0

    async def slow_radarr_tags(_u: str):
        await asyncio.sleep(latency)
        return {42}

    async def slow_radarr_queue():
        await asyncio.sleep(latency)
        return []

    async def slow_sonarr_tags(_u: str):
        await asyncio.sleep(latency)
        return {42}

    async def slow_sonarr_queue():
        await asyncio.sleep(latency)
        return _make_sonarr_season_pack(24, download_id="pack-hash-24")

    async def slow_sonarr_request(method: str, path: str, **_kwargs):
        nonlocal arr_delete_http_calls
        assert method == "DELETE"
        assert path == "/api/v3/queue/bulk"
        arr_delete_http_calls += 1
        await asyncio.sleep(latency)
        return None

    async def slow_qb_request(method: str, path: str, **_kwargs):
        nonlocal qb_delete_http_calls
        assert method == "POST"
        assert path == "/api/v2/torrents/delete"
        qb_delete_http_calls += 1
        await asyncio.sleep(latency)
        return None

    async def fast_telemetry(_u):
        return {
            "available": True,
            "downloads": [
                {"hash": "lingering-a", "clean_title": "Severance", "name": "Severance.S02.A"},
                {"hash": "lingering-b", "clean_title": "Severance", "name": "Severance.S02.B"},
                {"hash": "lingering-c", "clean_title": "Severance", "name": "Severance.S02.C"},
            ],
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_user_tag_ids", slow_radarr_tags)
    monkeypatch.setattr(radarr, "get_queue", slow_radarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", slow_sonarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", slow_sonarr_queue)
    monkeypatch.setattr(sonarr, "request", slow_sonarr_request)
    monkeypatch.setattr(qbittorrent, "request_qb", slow_qb_request)
    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fast_telemetry)

    # Measure lookup wave alone first to confirm 4 lookups run in 1 concurrent wave
    t_lookup = time.perf_counter()
    radarr_matches, sonarr_matches, lookup_failures, _maintenance = (
        await requests_router._find_user_arr_queue_matches(
            username=cancel_user.username,
            is_admin=False,
            title="Severance",
            media_type=None,
        )
    )
    lookup_elapsed = time.perf_counter() - t_lookup
    assert radarr_matches == []
    assert len(sonarr_matches) == 24
    assert lookup_failures == []
    # 4 serial calls would take >= 100ms; 1 concurrent wave takes ~25ms
    assert lookup_elapsed < 0.08, (
        f"Expected 1 concurrent lookup wave (~25ms), took {lookup_elapsed * 1000:.1f}ms"
    )

    # Now measure full end-to-end teardown (lookup + bulk Arr delete + bulk qBittorrent delete)
    t0 = time.perf_counter()
    teardown = await requests_router._teardown_user_downloads(
        user=cancel_user,
        title="Severance",
        media_type=None,
    )
    total_elapsed = time.perf_counter() - t0

    assert teardown["removed_arr"] == 24
    assert teardown["removed_torrents"] == 3
    assert teardown["failed_services"] == []
    assert arr_delete_http_calls == 1
    assert qb_delete_http_calls == 1
    # 3 serial waves (~75ms) vs 31 serial calls (>= 775ms)
    assert total_elapsed < 0.25, (
        f"Expected batched cancel < 250ms (vs >= 775ms serial), took {total_elapsed * 1000:.1f}ms"
    )
