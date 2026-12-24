"""Tests for copy-on-write payloads and transient-error fast-fail in ArrClient / SonarrClient."""

from __future__ import annotations

import logging
import time
from unittest.mock import AsyncMock

import httpx
import pytest
import respx

from app.integrations import arr as arr_mod
from app.integrations import base as base_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    scoped_request_deadline,
)
from app.resilience import run_bounded_batch
from app.services import admin_ops


@pytest.fixture
def configured_radarr(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "fake-radarr-key")
    radarr._clear_library_caches()
    radarr.get_tags.cache_clear()
    radarr.lookup.cache_clear()
    radarr.get_root_folders.cache_clear()
    radarr.get_quality_profiles.cache_clear()
    return radarr


@pytest.fixture
def configured_sonarr(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "fake-sonarr-key")
    sonarr._clear_library_caches()
    sonarr.get_tags.cache_clear()
    sonarr.lookup.cache_clear()
    sonarr.get_root_folders.cache_clear()
    sonarr.get_quality_profiles.cache_clear()
    return sonarr


def _transient_error(service: str, kind: str) -> IntegrationError:
    if kind == "maintenance":
        return ServiceMaintenanceError(service)
    return CircuitBreakerOpenError(service, retry_after=30)


# ---------------------------------------------------------------------------
# 1. Cache-mutation path: ensure_searchable_tag() / ensure_library_searchable_tags()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_radarr_ensure_library_searchable_tags_preserves_cache_on_put_failure_and_retries(
    configured_radarr,
):
    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[{"id": 10, "label": "anime"}, {"id": 11, "label": "non-anime"}]
    )
    library_route = respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {
                "id": 101,
                "title": "Dune",
                "monitored": True,
                "hasFile": False,
                "genres": ["Sci-Fi"],
                "tags": [5],
            }
        ]
    )
    put_route = respx.put("http://radarr.test:7878/api/v3/movie/101").mock(
        side_effect=[
            respx.MockResponse(500, json={"message": "temporary failure"}),
            respx.MockResponse(200, json={"id": 101}),
        ]
    )

    # First pass fails PUT; error propagates because updated == 0 and cache is NOT cleared.
    with pytest.raises(IntegrationError):
        await configured_radarr.ensure_library_searchable_tags()

    assert library_route.call_count == 1
    assert put_route.call_count == 1

    # Cached item from get_library_movies() still has its original tags list untouched.
    cached_movies = await configured_radarr.get_library_movies()
    assert library_route.call_count == 1  # served from @async_ttl_cache
    assert cached_movies[0]["tags"] == [5]

    # Retry immediately (without waiting for cache expiry) attempts PUT again and succeeds.
    updated = await configured_radarr.ensure_library_searchable_tags()
    assert updated == 1
    assert put_route.call_count == 2
    assert '"tags":[5,11]' in put_route.calls.last.request.read().decode().replace(" ", "")


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_ensure_library_searchable_tags_preserves_cache_on_put_failure_and_retries(
    configured_sonarr,
):
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[{"id": 20, "label": "anime"}, {"id": 21, "label": "non-anime"}]
    )
    library_route = respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 201,
                "title": "Frieren",
                "monitored": True,
                "seriesType": "anime",
                "statistics": {"episodeFileCount": 0},
                "tags": [3],
            }
        ]
    )
    put_route = respx.put("http://sonarr.test:8989/api/v3/series/201").mock(
        side_effect=[
            respx.MockResponse(500, json={"message": "temporary failure"}),
            respx.MockResponse(200, json={"id": 201}),
        ]
    )

    with pytest.raises(IntegrationError):
        await configured_sonarr.ensure_library_searchable_tags()

    assert library_route.call_count == 1
    assert put_route.call_count == 1

    cached_series = await configured_sonarr.get_library_series()
    assert library_route.call_count == 1  # served from @async_ttl_cache
    assert cached_series[0]["tags"] == [3]

    updated = await configured_sonarr.ensure_library_searchable_tags()
    assert updated == 1
    assert put_route.call_count == 2
    assert '"tags":[3,20]' in put_route.calls.last.request.read().decode().replace(" ", "")


# ---------------------------------------------------------------------------
# 2. Cache-mutation path: _add_or_search() & _prepare_existing_item_update()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_radarr_add_or_search_preserves_cached_item_on_put_failure(configured_radarr):
    ext_route = respx.get("http://radarr.test:7878/api/v3/movie").respond(
        json=[
            {
                "id": 55,
                "title": "Inception",
                "year": 2010,
                "tmdbId": 27205,
                "monitored": False,
                "hasFile": False,
                "genres": ["Sci-Fi"],
                "tags": [5],
            }
        ]
    )
    respx.get("http://radarr.test:7878/api/v3/tag").respond(
        json=[{"id": 10, "label": "anime"}, {"id": 11, "label": "non-anime"}]
    )
    put_route = respx.put("http://radarr.test:7878/api/v3/movie/55").respond(
        status_code=500, json={"message": "db locked"}
    )
    cmd_route = respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 99}
    )

    res = await configured_radarr.add_or_search_movie(tmdb_id=27205, monitored=True, search_now=True)

    assert res["ok"] is True
    assert res["monitored"] is False
    assert "warning" in res
    assert put_route.call_count == 1
    assert cmd_route.call_count == 1
    put_body = put_route.calls.last.request.read().decode().replace(" ", "")
    assert '"monitored":true' in put_body
    assert '"tags":[5,11]' in put_body

    # Cached entry from get_by_external_id() retains original monitored and tags.
    cached = await configured_radarr.get_by_external_id(27205)
    assert ext_route.call_count == 1  # still cached
    assert cached is not None
    assert cached["monitored"] is False
    assert cached["tags"] == [5]


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_add_or_search_preserves_cached_item_and_seasons_on_put_failure(
    configured_sonarr,
):
    ext_route = respx.get("http://sonarr.test:8989/api/v3/series").respond(
        json=[
            {
                "id": 88,
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": False,
                "genres": ["Drama"],
                "tags": [7],
                "seasons": [
                    {"seasonNumber": 1, "monitored": False},
                    {"seasonNumber": 2, "monitored": False},
                ],
                "statistics": {"episodeFileCount": 0, "episodeCount": 19},
            }
        ]
    )
    respx.get("http://sonarr.test:8989/api/v3/tag").respond(
        json=[{"id": 11, "label": "non-anime"}]
    )
    put_route = respx.put("http://sonarr.test:8989/api/v3/series/88").respond(
        status_code=500, json={"message": "write error"}
    )
    cmd_route = respx.post("http://sonarr.test:8989/api/v3/command").respond(
        status_code=201, json={"id": 42}
    )

    res = await configured_sonarr.add_or_search_series(
        tvdb_id=371980, season=1, monitored=True, search_now=True
    )

    assert res["ok"] is True
    assert res["monitored"] is False
    assert "warning" in res
    assert put_route.call_count == 1
    assert cmd_route.call_count == 1
    put_body = put_route.calls.last.request.read().decode().replace(" ", "")
    assert '"monitored":true' in put_body
    assert '"tags":[7,11]' in put_body

    # Cached entry retains original monitored, tags, and season monitored flags.
    cached = await configured_sonarr.get_by_external_id(371980)
    assert ext_route.call_count == 1  # still cached
    assert cached is not None
    assert cached["monitored"] is False
    assert cached["tags"] == [7]
    assert cached["seasons"] == [
        {"seasonNumber": 1, "monitored": False},
        {"seasonNumber": 2, "monitored": False},
    ]


# ---------------------------------------------------------------------------
# 3. Cache-mutation path: SonarrClient._build_add_payload_extras()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_sonarr_build_add_payload_extras_does_not_mutate_cached_lookup(configured_sonarr):
    lookup_route = respx.get("http://sonarr.test:8989/api/v3/series/lookup").respond(
        json=[
            {
                "title": "Severance",
                "tvdbId": 371980,
                "seasons": [
                    {"seasonNumber": 1, "monitored": True},
                    {"seasonNumber": 2, "monitored": True},
                ],
            }
        ]
    )

    candidates = await configured_sonarr.lookup("Severance")
    extras = configured_sonarr._build_add_payload_extras(
        candidates[0], monitored=True, search_now=True, season=1
    )

    assert extras["seasons"] == [
        {"seasonNumber": 1, "monitored": True},
        {"seasonNumber": 2, "monitored": False},
    ]

    # Cached lookup() result retains its original seasons dicts untouched.
    cached_candidates = await configured_sonarr.lookup("Severance")
    assert lookup_route.call_count == 1  # served from @async_ttl_cache
    assert cached_candidates[0]["seasons"] == [
        {"seasonNumber": 1, "monitored": True},
        {"seasonNumber": 2, "monitored": True},
    ]


# ---------------------------------------------------------------------------
# 4. Transient-error fast-fail & zero WARNING logs across all four guarded paths
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["maintenance", "breaker"])
async def test_category_tags_for_candidate_fast_fails_on_transient_errors(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    kind: str,
):
    err = _transient_error("radarr", kind)
    monkeypatch.setattr(configured_radarr, "get_category_tag_ids", AsyncMock(side_effect=err))

    with caplog.at_level(logging.DEBUG, logger="app.integrations.arr"):
        with pytest.raises(type(err)):
            await configured_radarr._category_tags_for_candidate(
                {"title": "Dune", "genres": ["Sci-Fi"]}, media_type="movie"
            )

    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["maintenance", "breaker"])
async def test_blocklist_and_research_fast_fails_on_transient_errors(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    kind: str,
):
    err = _transient_error("radarr", kind)
    delete_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(configured_radarr, "get_queue", AsyncMock(side_effect=err))
    monkeypatch.setattr(configured_radarr, "delete_queue_item", delete_mock)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.arr"):
        with pytest.raises(type(err)):
            await configured_radarr.blocklist_and_research(queue_id=999)

    assert delete_mock.await_count == 0
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["maintenance", "breaker"])
async def test_add_or_search_fast_fails_on_put_transient_errors(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    kind: str,
):
    err = _transient_error("radarr", kind)
    cached_item = {
        "id": 55,
        "title": "Inception",
        "year": 2010,
        "tmdbId": 27205,
        "monitored": False,
        "hasFile": False,
        "tags": [5],
    }
    search_mock = AsyncMock()
    monkeypatch.setattr(configured_radarr, "get_by_external_id", AsyncMock(return_value=cached_item))
    monkeypatch.setattr(configured_radarr, "get_category_tag_ids", AsyncMock(return_value={"non-anime": 11}))
    monkeypatch.setattr(configured_radarr, "put", AsyncMock(side_effect=err))
    monkeypatch.setattr(configured_radarr, "_search_existing_item", search_mock)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.arr"):
        with pytest.raises(type(err)):
            await configured_radarr.add_or_search_movie(tmdb_id=27205, monitored=True, search_now=True)

    assert search_mock.await_count == 0
    assert cached_item["monitored"] is False
    assert cached_item["tags"] == [5]
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["maintenance", "breaker"])
async def test_sonarr_search_existing_item_fast_fails_on_episode_put_transient_errors(
    configured_sonarr,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    kind: str,
):
    err = _transient_error("sonarr", kind)
    ep = {"id": 1004, "seasonNumber": 1, "episodeNumber": 4, "monitored": False}
    search_ep_mock = AsyncMock()
    monkeypatch.setattr(configured_sonarr, "get_episodes", AsyncMock(return_value=[ep]))
    monkeypatch.setattr(configured_sonarr, "put", AsyncMock(side_effect=err))
    monkeypatch.setattr(configured_sonarr, "search_episodes", search_ep_mock)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.arr"):
        with pytest.raises(type(err)):
            await configured_sonarr._search_existing_item(
                {"id": 88, "title": "Fallout", "monitored": True},
                88,
                search_now=True,
                update_errors=[],
                season=1,
                episode=4,
            )

    assert search_ep_mock.await_count == 0
    assert ep["monitored"] is False
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)


# ---------------------------------------------------------------------------
# 5. Non-transient errors route through log_integration_failure() with redaction
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_non_transient_errors_log_sanitized_warning_and_continue(
    configured_radarr,
    configured_sonarr,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    secret_err = IntegrationError("radarr", "HTTP 500 apikey=supersecret123", status_code=500)

    # 1. _category_tags_for_candidate
    monkeypatch.setattr(configured_radarr, "get_category_tag_ids", AsyncMock(side_effect=secret_err))
    with caplog.at_level(logging.WARNING, logger="app.integrations.arr"):
        tags = await configured_radarr._category_tags_for_candidate({"title": "Dune"}, media_type="movie")
    assert tags == []
    assert len(caplog.records) == 1
    assert "supersecret123" not in caplog.records[0].message

    # 2. blocklist_and_research
    caplog.clear()
    delete_mock = AsyncMock(return_value=True)
    monkeypatch.setattr(configured_radarr, "get_queue", AsyncMock(side_effect=secret_err))
    monkeypatch.setattr(configured_radarr, "delete_queue_item", delete_mock)
    with caplog.at_level(logging.WARNING, logger="app.integrations.arr"):
        res = await configured_radarr.blocklist_and_research(queue_id=123)
    assert res["deleted"] is True
    assert delete_mock.await_count == 1
    assert len(caplog.records) == 1
    assert "supersecret123" not in caplog.records[0].message

    # 3. SonarrClient._search_existing_item
    caplog.clear()
    sonarr_err = IntegrationError("sonarr", "HTTP 500 apikey=sonarrsecret999", status_code=500)
    search_ep_mock = AsyncMock(return_value={"id": 7})
    monkeypatch.setattr(
        configured_sonarr,
        "get_episodes",
        AsyncMock(return_value=[{"id": 1004, "seasonNumber": 1, "episodeNumber": 4, "monitored": False}]),
    )
    monkeypatch.setattr(configured_sonarr, "put", AsyncMock(side_effect=sonarr_err))
    monkeypatch.setattr(configured_sonarr, "search_episodes", search_ep_mock)
    update_errors: list[str] = []
    with caplog.at_level(logging.WARNING, logger="app.integrations.arr"):
        info = await configured_sonarr._search_existing_item(
            {"id": 88, "title": "Fallout", "monitored": True},
            88,
            search_now=True,
            update_errors=update_errors,
            season=1,
            episode=4,
        )
    assert search_ep_mock.await_count == 1
    assert info["monitored"] is False
    assert len(update_errors) == 1
    assert len(caplog.records) == 1
    assert "sonarrsecret999" not in caplog.records[0].message


# ---------------------------------------------------------------------------
# 5. Monotonic deadline propagation, nested inheritance, and Arr workflow caps
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_service_client_request_forwards_explicit_and_scoped_deadlines(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
):
    recorded_deadlines: list[float | None] = []

    async def fake_send(method: str, url: str, **kwargs):
        recorded_deadlines.append(kwargs.get("deadline"))
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(configured_radarr, "_send", fake_send)

    # Default: no deadline active -> None
    await configured_radarr.get("/api/v3/tag")
    assert recorded_deadlines[-1] is None

    # Explicit deadline argument is forwarded
    explicit = time.monotonic() + 10.0
    await configured_radarr.get("/api/v3/tag", deadline=explicit)
    assert recorded_deadlines[-1] == explicit

    # Scoped context deadline is forwarded
    with scoped_request_deadline(15.0) as scoped:
        await configured_radarr.get("/api/v3/tag")
        assert recorded_deadlines[-1] == scoped

        # Tighter explicit deadline wins over wider context deadline
        tighter = scoped - 5.0
        await configured_radarr.get("/api/v3/tag", deadline=tighter)
        assert recorded_deadlines[-1] == tighter

        # Wider explicit deadline does not extend tighter context deadline
        wider = scoped + 30.0
        await configured_radarr.get("/api/v3/tag", deadline=wider)
        assert recorded_deadlines[-1] == scoped


def test_scoped_request_deadline_nested_inheritance(monkeypatch: pytest.MonkeyPatch):
    now = [1000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])

    with scoped_request_deadline(25.0) as outer:
        assert outer == 1025.0
        now[0] = 1010.0
        # Inner 25s would be 1035.0 (> 1025.0): must keep outer 1025.0
        with scoped_request_deadline(25.0) as inner_same:
            assert inner_same == 1025.0
            assert base_mod._request_deadline_var.get() == 1025.0
        # Inner 5s is 1015.0 (< 1025.0): tightens to 1015.0, restores 1025.0 on exit
        with scoped_request_deadline(5.0) as inner_tighter:
            assert inner_tighter == 1015.0
            assert base_mod._request_deadline_var.get() == 1015.0
        assert base_mod._request_deadline_var.get() == 1025.0

    assert base_mod._request_deadline_var.get() is None


@pytest.mark.asyncio
@respx.mock
async def test_add_or_search_respects_shared_deadline_and_stops_subsequent_calls(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [2000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])

    def slow_lookup(_request: httpx.Request) -> httpx.Response:
        # Simulate lookup consuming the entire 35s budget.
        now[0] += arr_mod.ARR_ADD_OR_SEARCH_DEADLINE_SECONDS + 1.0
        return httpx.Response(
            200,
            json=[{"title": "Dune", "year": 2021, "tmdbId": 438631}],
        )

    lookup_route = respx.get("http://radarr.test:7878/api/v3/movie/lookup").mock(
        side_effect=slow_lookup
    )
    library_route = respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])

    with pytest.raises(IntegrationError) as exc_info:
        await configured_radarr.add_or_search_movie(term="Dune", year=2021)

    assert lookup_route.call_count == 1
    # Deadline expired before get_by_external_id -> no second HTTP request made.
    assert library_route.call_count == 0
    assert "timed out" in str(exc_info.value).lower() or "deadline" in str(exc_info.value).lower()


@pytest.mark.asyncio
@respx.mock
async def test_blocklist_and_research_and_admin_ops_share_nested_deadline(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [3000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])

    seen_deadlines: list[float | None] = []
    orig_send = configured_radarr._send

    async def spy_send(method: str, url: str, **kwargs):
        seen_deadlines.append(kwargs.get("deadline"))
        return await orig_send(method, url, **kwargs)

    monkeypatch.setattr(configured_radarr, "_send", spy_send)

    def slow_secondary_delete(_request: httpx.Request) -> httpx.Response:
        # Consume 20s during the secondary queue item delete (leaving 5s of the 25s budget).
        now[0] += 20.0
        return httpx.Response(200, json={})

    def slow_primary_delete(_request: httpx.Request) -> httpx.Response:
        # Consume the remaining 6s during the primary delete so research cannot fire.
        now[0] += 6.0
        return httpx.Response(200, json={})

    secondary_route = respx.delete("http://radarr.test:7878/api/v3/queue/bulk").mock(
        side_effect=slow_secondary_delete
    )
    primary_route = respx.delete("http://radarr.test:7878/api/v3/queue/201").mock(
        side_effect=slow_primary_delete
    )
    command_route = respx.post("http://radarr.test:7878/api/v3/command").respond(
        status_code=201, json={"id": 9}
    )

    with pytest.raises(admin_ops.AdminOpsError) as exc_info:
        await admin_ops._execute_arr_blocklist_and_research(
            configured_radarr,
            "blocklist_and_research",
            [201, 202],
            item_id=55,
        )

    assert exc_info.value.error_code == "blocklist_failed"
    assert secondary_route.call_count == 1
    assert primary_route.call_count == 1
    # Research command must NOT be sent because the shared 25s deadline expired.
    assert command_route.call_count == 0
    # Outer deadline (3025.0) was inherited by blocklist_and_research, never extended.
    assert len(seen_deadlines) == 3
    assert all(d == 3000.0 + arr_mod.ARR_BLOCKLIST_DEADLINE_SECONDS for d in seen_deadlines)


@pytest.mark.asyncio
async def test_run_bounded_batch_deadline_cutoff_skips_pending_items(
    monkeypatch: pytest.MonkeyPatch,
):
    from app import resilience as resilience_mod

    now = [4000.0]
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    processed: list[int] = []

    async def worker(item: int) -> int:
        processed.append(item)
        now[0] += 3.0
        return item * 10

    outcome = await run_bounded_batch(
        [1, 2, 3, 4, 5],
        worker,
        concurrency=1,
        deadline=4005.0,
    )

    assert processed == [1, 2]
    assert outcome.values == [10, 20]
    assert outcome.skipped_count == 3
    assert outcome.aborted is False
    assert outcome.has_errors is False


@pytest.mark.asyncio
async def test_ensure_library_searchable_tags_deadline_cutoff_clears_cache_and_returns_partial(
    configured_radarr,
    monkeypatch: pytest.MonkeyPatch,
):
    from app import resilience as resilience_mod

    now = [5000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(arr_mod, "ARR_TAG_SYNC_CONCURRENCY", 1)
    monkeypatch.setattr(arr_mod, "ARR_TAG_SYNC_DEADLINE_SECONDS", 10.0)

    items = [
        {"id": i, "title": f"Movie {i}", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []}
        for i in range(1, 6)
    ]
    put_ids: list[int] = []
    cache_clears = 0

    async def fake_put(path: str, json: dict):
        put_ids.append(int(path.rsplit("/", 1)[-1]))
        now[0] += 6.0  # Item 1 -> 5006, Item 2 -> 5012 (>= 5010 deadline)
        return json

    def spy_clear():
        nonlocal cache_clears
        cache_clears += 1

    monkeypatch.setattr(configured_radarr, "get_category_tag_ids", AsyncMock(return_value={"anime": 1, "non-anime": 2}))
    monkeypatch.setattr(configured_radarr, "get_library_items", AsyncMock(return_value=items))
    monkeypatch.setattr(configured_radarr, "put", fake_put)
    monkeypatch.setattr(configured_radarr, "_clear_library_caches", spy_clear)

    updated = await configured_radarr.ensure_library_searchable_tags()

    assert updated == 2
    assert put_ids == [1, 2]
    assert cache_clears == 1

