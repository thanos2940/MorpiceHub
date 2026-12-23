"""Unit tests for PlexDiscoverClient item parsing and watchlist write error handling."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from app.integrations import base as base_module
from app.integrations.base import TTL_METADATA, TTL_QUERY, IntegrationError
from app.integrations.plex_discover import PlexDiscoverClient, plex_discover


class _StubHttpClient:
    def __init__(self, handler):
        self.handler = handler
        self.calls: list[dict] = []

    async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
        req = httpx.Request(method, url, params=kwargs.get("params"), headers=kwargs.get("headers"))
        self.calls.append({"method": method, "url": str(req.url), "kwargs": kwargs})
        return self.handler(req)


async def test_search_parses_filters_deduplicates_truncates_and_limits(monkeypatch):
    long_summary = "A" * 350
    payload = {
        "MediaContainer": {
            "SearchResults": [
                {
                    "SearchResult": [
                        {
                            "Metadata": {
                                "type": "person",
                                "ratingKey": "person-1",
                                "title": "Ignored Person",
                            }
                        },
                        {
                            "Metadata": {
                                "type": "movie",
                                "ratingKey": 101,
                                "guid": "plex://movie/101",
                                "title": "Dune",
                                "year": 2021,
                                "summary": long_summary,
                                "thumb": "https://img.example/dune.jpg",
                            }
                        },
                        {
                            "Metadata": {
                                "type": "movie",
                                "ratingKey": "101",
                                "guid": "plex://movie/101",
                                "title": "Dune Duplicate String Key",
                                "year": 2021,
                            }
                        },
                    ]
                }
            ],
            "SearchResult": [
                {
                    "Metadata": {
                        "type": "show",
                        "guid": "plex://show/5d776b9abc/",
                        "title": "Severance",
                        "year": 2022,
                        "summary": None,
                        "thumb": "https://img.example/severance.jpg",
                    }
                },
                {
                    "Metadata": {
                        "type": "movie",
                        "title": "Missing Key And Guid",
                    }
                },
            ],
            "Metadata": [
                {
                    "type": "movie",
                    "ratingKey": "5d776b9abc",
                    "title": "Severance Duplicate Via Guid Key",
                },
                {
                    "type": "movie",
                    "ratingKey": "303",
                    "guid": "plex://movie/303",
                    "title": "Arrival",
                    "year": 2016,
                    "summary": "Linguist meets visitors",
                    "thumb": "https://img.example/arrival.jpg",
                },
            ],
        }
    }

    discover = PlexDiscoverClient()

    async def fake_request(*_args, **_kwargs):
        return payload

    monkeypatch.setattr(discover, "request", fake_request)

    results = await discover.search("dune", "user-token", limit=2)

    assert results == [
        {
            "title": "Dune",
            "year": 2021,
            "media_type": "movie",
            "rating_key": "101",
            "guid": "plex://movie/101",
            "summary": "A" * 300,
            "thumb": "https://img.example/dune.jpg",
        },
        {
            "title": "Severance",
            "year": 2022,
            "media_type": "show",
            "rating_key": "5d776b9abc",
            "guid": "plex://show/5d776b9abc/",
            "summary": "",
            "thumb": "https://img.example/severance.jpg",
        },
    ]


@pytest.mark.parametrize("payload", [None, {}, {"MediaContainer": None}, {"MediaContainer": {}}])
async def test_search_and_watchlist_handle_empty_or_missing_containers(monkeypatch, payload):
    discover = PlexDiscoverClient()

    async def fake_request(*_args, **_kwargs):
        return payload

    monkeypatch.setattr(discover, "request", fake_request)

    assert await discover.search("anything", "user-token") == []
    assert await discover.get_watchlist("user-token") == []


async def test_get_watchlist_defaults_unknown_type_deduplicates_and_has_no_client_cap(monkeypatch):
    long_summary = "B" * 320
    payload = {
        "MediaContainer": {
            "Metadata": [
                {
                    "type": "clip",
                    "ratingKey": 42,
                    "guid": "plex://clip/42",
                    "title": "Bonus Feature",
                    "year": 2020,
                    "summary": long_summary,
                    "thumb": "https://img.example/bonus.jpg",
                },
                {
                    "type": "movie",
                    "ratingKey": "42",
                    "guid": "plex://movie/42",
                    "title": "Duplicate Int/Str Key",
                },
                {
                    "type": "show",
                    "guid": "plex://show/show-key-99",
                    "title": "The Bear",
                    "year": 2022,
                    "summary": "Chef returns home",
                    "thumb": "https://img.example/bear.jpg",
                },
                {
                    "ratingKey": "77",
                    "title": "No Type Field",
                },
            ]
        }
    }

    discover = PlexDiscoverClient()

    async def fake_request(*_args, **_kwargs):
        return payload

    monkeypatch.setattr(discover, "request", fake_request)

    # Even when limit=1 is sent as query param, get_watchlist does not truncate parsed items.
    results = await discover.get_watchlist("user-token", limit=1)

    assert len(results) == 3
    assert results[0] == {
        "title": "Bonus Feature",
        "year": 2020,
        "media_type": "movie",
        "rating_key": "42",
        "guid": "plex://clip/42",
        "summary": "B" * 300,
        "thumb": "https://img.example/bonus.jpg",
    }
    assert results[1]["media_type"] == "show"
    assert results[1]["rating_key"] == "show-key-99"
    assert results[2]["media_type"] == "movie"
    assert results[2]["rating_key"] == "77"


async def test_watchlist_write_non_idempotent_http_errors_and_sanitization(monkeypatch):
    responses: list[httpx.Response] = []
    stub = _StubHttpClient(lambda _req: responses.pop(0))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    discover = PlexDiscoverClient()

    # Case-insensitive "already" on add 400 is idempotent.
    responses.append(httpx.Response(400, text="Item ALREADY in watchlist"))
    assert await discover.add_to_watchlist("rk-1", "secret-token") is True
    assert "/actions/addToWatchlist" in stub.calls[-1]["url"]

    # Non-idempotent 400 on add raises IntegrationError with formatted status and body.
    responses.append(httpx.Response(400, text="Invalid ratingKey parameter"))
    with pytest.raises(IntegrationError) as add_400_exc:
        await discover.add_to_watchlist("rk-bad", "secret-token")
    assert add_400_exc.value.status_code == 400
    assert str(add_400_exc.value) == "[plex-discover] HTTP 400: Invalid ratingKey parameter"

    # Empty error body omits trailing colon and detail.
    responses.append(httpx.Response(500, text=""))
    with pytest.raises(IntegrationError) as add_500_exc:
        await discover.add_to_watchlist("rk-2", "secret-token")
    assert add_500_exc.value.status_code == 500
    assert str(add_500_exc.value) == "[plex-discover] HTTP 500"

    # Non-idempotent 503 on remove formats and redacts sensitive tokens.
    responses.append(httpx.Response(503, text="Upstream failed with X-Plex-Token=my-secret-tok"))
    with pytest.raises(IntegrationError) as remove_503_exc:
        await discover.remove_from_watchlist("rk-3", "secret-token")
    assert "/actions/removeFromWatchlist" in stub.calls[-1]["url"]
    assert remove_503_exc.value.status_code == 503
    assert str(remove_503_exc.value).startswith("[plex-discover] HTTP 503: ")
    assert "my-secret-tok" not in str(remove_503_exc.value)


def _watchlist_response(items: list[dict]) -> httpx.Response:
    return httpx.Response(200, json={"MediaContainer": {"Metadata": items}})


def _search_response(items: list[dict]) -> httpx.Response:
    return httpx.Response(
        200,
        json={"MediaContainer": {"SearchResult": [{"Metadata": item} for item in items]}},
    )


async def test_get_watchlist_caches_for_ttl_query_and_returns_isolated_copies(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    stub = _StubHttpClient(
        lambda _req: _watchlist_response(
            [{"type": "movie", "ratingKey": "rk-1", "title": "Dune", "year": 2021}]
        )
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    first = await plex_discover.get_watchlist("token-a")
    first.append({"title": "Mutated"})
    first[0]["title"] = "Corrupted"

    clock[0] += TTL_QUERY - 1
    second = await plex_discover.get_watchlist("token-a", limit=50)

    assert len(stub.calls) == 1
    assert "/library/sections/watchlist/all" in stub.calls[0]["url"]
    assert len(second) == 1
    assert second[0]["title"] == "Dune"

    # Past TTL_QUERY, a fresh upstream GET is issued.
    clock[0] += 2
    third = await plex_discover.get_watchlist("token-a")
    assert len(stub.calls) == 2
    assert third == second


async def test_search_caches_with_normalized_query_and_canonical_args(monkeypatch):
    clock = [2000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    stub = _StubHttpClient(
        lambda _req: _search_response(
            [{"type": "movie", "ratingKey": "rk-dune", "title": "Dune", "year": 2021}]
        )
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    first = await plex_discover.search("Dune", "token-a")
    first.append({"title": "Mutated"})
    first[0]["title"] = "Corrupted"

    clock[0] += TTL_METADATA - 1
    second = await plex_discover.search("  dune  ", "token-a")
    third = await plex_discover.search("DUNE", "token-a", media_type=None, limit=6)

    assert len(stub.calls) == 1
    assert "/library/search" in stub.calls[0]["url"]
    assert len(second) == 1
    assert second[0]["title"] == "Dune"
    assert third == second

    # Distinct media_type or limit uses a separate cache key.
    await plex_discover.search("dune", "token-a", media_type="movie")
    assert len(stub.calls) == 2

    # Past TTL_METADATA, the original key expires and refetches.
    clock[0] += 2
    await plex_discover.search("Dune", "token-a")
    assert len(stub.calls) == 3


async def test_concurrent_get_watchlist_and_search_coalesce_inflight_requests(monkeypatch):
    watchlist_calls = 0
    search_calls = 0
    watchlist_gate = asyncio.Event()
    search_gate = asyncio.Event()

    class _SlowStubHttpClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            nonlocal watchlist_calls, search_calls
            if "/library/sections/watchlist/all" in url:
                watchlist_calls += 1
                await watchlist_gate.wait()
                return _watchlist_response(
                    [{"type": "movie", "ratingKey": "rk-1", "title": "Dune", "year": 2021}]
                )
            if "/library/search" in url:
                search_calls += 1
                await search_gate.wait()
                return _search_response(
                    [{"type": "movie", "ratingKey": "rk-2", "title": "Arrival", "year": 2016}]
                )
            raise AssertionError(f"Unexpected URL: {url}")

    slow_stub = _SlowStubHttpClient()

    async def fake_get_client():
        return slow_stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    watchlist_task = asyncio.gather(
        plex_discover.get_watchlist("token-a"),
        plex_discover.get_watchlist("token-a"),
        plex_discover.get_watchlist("token-a", limit=50),
    )
    search_task = asyncio.gather(
        plex_discover.search("Arrival", "token-a"),
        plex_discover.search("  arrival  ", "token-a"),
        plex_discover.search("ARRIVAL", "token-a", limit=6),
    )

    await asyncio.sleep(0)
    watchlist_gate.set()
    search_gate.set()

    watchlist_results = await watchlist_task
    search_results = await search_task

    assert watchlist_calls == 1
    assert search_calls == 1
    assert all(res == watchlist_results[0] for res in watchlist_results)
    assert all(res == search_results[0] for res in search_results)


async def test_cache_isolates_different_user_tokens(monkeypatch):
    def handler(req: httpx.Request) -> httpx.Response:
        token = req.headers.get("X-Plex-Token", "")
        if "/library/sections/watchlist/all" in str(req.url):
            return _watchlist_response(
                [{"type": "movie", "ratingKey": f"rk-{token}", "title": f"List {token}"}]
            )
        return _search_response(
            [{"type": "movie", "ratingKey": f"sr-{token}", "title": f"Search {token}"}]
        )

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    wl_a = await plex_discover.get_watchlist("token-alice")
    wl_b = await plex_discover.get_watchlist("token-bob")
    assert wl_a[0]["rating_key"] == "rk-token-alice"
    assert wl_b[0]["rating_key"] == "rk-token-bob"

    sr_a = await plex_discover.search("Dune", "token-alice")
    sr_b = await plex_discover.search("Dune", "token-bob")
    assert sr_a[0]["rating_key"] == "sr-token-alice"
    assert sr_b[0]["rating_key"] == "sr-token-bob"

    # Both users' entries are cached independently; repeated calls do not add requests.
    assert await plex_discover.get_watchlist("token-alice") == wl_a
    assert await plex_discover.get_watchlist("token-bob") == wl_b
    assert await plex_discover.search("dune", "token-alice") == sr_a
    assert await plex_discover.search("dune", "token-bob") == sr_b
    assert len(stub.calls) == 4


async def test_watchlist_mutations_invalidate_get_watchlist_cache(monkeypatch):
    version = [1]
    mutation_responses: list[httpx.Response] = [
        httpx.Response(200, text=""),
        httpx.Response(400, text="Item already on watchlist"),
        httpx.Response(200, text=""),
        httpx.Response(404, text="Not found"),
        httpx.Response(500, text="Server error"),
    ]

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "PUT":
            return mutation_responses.pop(0)
        if "/library/search" in str(req.url):
            return _search_response([{"type": "movie", "ratingKey": "sr-1", "title": "Dune"}])
        return _watchlist_response(
            [{"type": "movie", "ratingKey": f"rk-v{version[0]}", "title": f"Item v{version[0]}"}]
        )

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    # Prime both watchlist and search caches.
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v1"
    assert (await plex_discover.search("Dune", "token-a"))[0]["rating_key"] == "sr-1"
    get_watchlist_calls = lambda: sum(
        1 for c in stub.calls if c["method"] == "GET" and "/library/sections/watchlist/all" in c["url"]
    )
    get_search_calls = lambda: sum(
        1 for c in stub.calls if c["method"] == "GET" and "/library/search" in c["url"]
    )
    assert get_watchlist_calls() == 1
    assert get_search_calls() == 1

    # 1. Successful add_to_watchlist clears watchlist cache.
    version[0] = 2
    assert await plex_discover.add_to_watchlist("rk-v2", "token-a") is True
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v2"
    assert get_watchlist_calls() == 2

    # 2. Idempotent add_to_watchlist (400 already) clears watchlist cache.
    version[0] = 3
    assert await plex_discover.add_to_watchlist("rk-v2", "token-a") is True
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v3"
    assert get_watchlist_calls() == 3

    # 3. Successful remove_from_watchlist clears watchlist cache.
    version[0] = 4
    assert await plex_discover.remove_from_watchlist("rk-v2", "token-a") is True
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v4"
    assert get_watchlist_calls() == 4

    # 4. Idempotent remove_from_watchlist (404) clears watchlist cache.
    version[0] = 5
    assert await plex_discover.remove_from_watchlist("rk-v2", "token-a") is True
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v5"
    assert get_watchlist_calls() == 5

    # 5. Non-idempotent failure does not clear the watchlist cache.
    version[0] = 6
    with pytest.raises(IntegrationError):
        await plex_discover.remove_from_watchlist("rk-v2", "token-a")
    assert (await plex_discover.get_watchlist("token-a"))[0]["rating_key"] == "rk-v5"
    assert get_watchlist_calls() == 5

    # Search cache remains intact across watchlist mutations.
    await plex_discover.search("Dune", "token-a")
    assert get_search_calls() == 1


async def test_integration_error_is_not_cached_for_get_watchlist_or_search(monkeypatch):
    watchlist_outcomes: list[httpx.Response] = [
        httpx.Response(503, text="Upstream unavailable"),
        _watchlist_response([{"type": "movie", "ratingKey": "rk-ok", "title": "Recovered"}]),
    ]
    search_outcomes: list[httpx.Response] = [
        httpx.Response(503, text="Upstream unavailable"),
        _search_response([{"type": "movie", "ratingKey": "sr-ok", "title": "Recovered"}]),
    ]

    def handler(req: httpx.Request) -> httpx.Response:
        if "/library/sections/watchlist/all" in str(req.url):
            return watchlist_outcomes.pop(0)
        return search_outcomes.pop(0)

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    with pytest.raises(IntegrationError):
        await plex_discover.get_watchlist("token-a")
    recovered_wl = await plex_discover.get_watchlist("token-a")
    assert recovered_wl[0]["rating_key"] == "rk-ok"

    with pytest.raises(IntegrationError):
        await plex_discover.search("Dune", "token-a")
    recovered_sr = await plex_discover.search("Dune", "token-a")
    assert recovered_sr[0]["rating_key"] == "sr-ok"


async def test_public_cache_helpers_exposed_on_search_and_get_watchlist():
    for method in (plex_discover.search, plex_discover.get_watchlist):
        for attr in ("cache_clear", "cache_get", "cache_has", "cache_set"):
            assert callable(getattr(method, attr, None)), f"Missing {attr} on {method.__name__}"

    plex_discover.get_watchlist.cache_set([{"rating_key": "seeded"}], plex_discover, "token-seed", 50)
    assert plex_discover.get_watchlist.cache_has(plex_discover, "token-seed", 50) is True
    assert plex_discover.get_watchlist.cache_get(plex_discover, "token-seed", 50) == [
        {"rating_key": "seeded"}
    ]
    plex_discover.get_watchlist.cache_clear()
    assert plex_discover.get_watchlist.cache_has(plex_discover, "token-seed", 50) is False


async def test_polling_and_multi_tool_workload_reduces_upstream_http_calls(monkeypatch):
    """Regression check: 10s active polling + multi-tool turns coalesce to 1 GET per window."""
    clock = [5000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "PUT":
            return httpx.Response(200, text="")
        if "/library/search" in str(req.url):
            return _search_response([{"type": "movie", "ratingKey": "rk-dune", "title": "Dune"}])
        return _watchlist_response([{"type": "movie", "ratingKey": "rk-1", "title": "Severance"}])

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    # Simulate 3 active 10-second polls within the 30-second TTL_QUERY window.
    logical_watchlist_calls = 0
    for poll_index in range(3):
        clock[0] = 5000.0 + poll_index * 10.0
        await plex_discover.get_watchlist("token-poll")
        logical_watchlist_calls += 1

    # Simulate a multi-tool chat turn hitting get_watchlist 6 times and search 2 times.
    for _ in range(6):
        await plex_discover.get_watchlist("token-poll")
        logical_watchlist_calls += 1

    await plex_discover.search("Dune", "token-poll")
    await plex_discover.search("  dune  ", "token-poll")

    watchlist_gets = sum(
        1 for c in stub.calls if c["method"] == "GET" and "/library/sections/watchlist/all" in c["url"]
    )
    search_gets = sum(
        1 for c in stub.calls if c["method"] == "GET" and "/library/search" in c["url"]
    )

    assert logical_watchlist_calls == 9
    assert watchlist_gets == 1, f"Expected 1 upstream watchlist GET for 9 reads, got {watchlist_gets}"
    assert search_gets == 1, f"Expected 1 upstream search GET for 2 normalized reads, got {search_gets}"

    # Watchlist mutation followed by immediate refresh must bypass stale cache.
    await plex_discover.add_to_watchlist("rk-dune", "token-poll")
    await plex_discover.get_watchlist("token-poll")
    watchlist_gets_after_mutation = sum(
        1 for c in stub.calls if c["method"] == "GET" and "/library/sections/watchlist/all" in c["url"]
    )
    assert watchlist_gets_after_mutation == 2


async def test_mutate_watchlist_enforces_12s_monotonic_deadline(monkeypatch):
    clock = [7000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    async def fake_sleep(delay: float) -> None:
        clock[0] += delay

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    discover = PlexDiscoverClient()
    seen_deadlines: list[float | None] = []
    real_send = discover._send

    async def spy_send(*args, **kwargs):
        seen_deadlines.append(kwargs.get("deadline"))
        return await real_send(*args, **kwargs)

    monkeypatch.setattr(discover, "_send", spy_send)

    attempt = [0]

    def handler(req: httpx.Request) -> httpx.Response:
        attempt[0] += 1
        if attempt[0] <= 2:
            # Simulate two 3.0s connect timeouts before the final attempt.
            clock[0] += 3.0
            raise httpx.ConnectTimeout("connect timed out", request=req)
        return httpx.Response(200, text="")

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    assert await discover.remove_from_watchlist("rk-99", "token-a") is True
    assert seen_deadlines == [pytest.approx(7012.0)]
    assert len(stub.calls) == 3

    # After 2x 3.0s connect timeouts + 0.3s + 0.6s backoffs = 6.9s elapsed,
    # the third attempt must have its read timeout capped to 5.1s (remaining of 12.0s).
    third_timeout = stub.calls[2]["kwargs"]["timeout"]
    assert isinstance(third_timeout, httpx.Timeout)
    assert third_timeout.read == pytest.approx(5.1)
    assert third_timeout.connect == pytest.approx(3.0)


async def test_mutate_watchlist_fails_cleanly_when_deadline_exhausted(monkeypatch):
    clock = [8000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    async def fake_sleep(delay: float) -> None:
        clock[0] += delay

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    def handler(req: httpx.Request) -> httpx.Response:
        # First connect hangs until 11.8s elapsed; remaining (0.2s) <= 0.3s backoff, so no retry.
        clock[0] += 11.8
        raise httpx.ConnectTimeout("slow connect", request=req)

    stub = _StubHttpClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    discover = PlexDiscoverClient()
    with pytest.raises(IntegrationError, match="timed out"):
        await discover.add_to_watchlist("rk-slow", "token-a")

    assert len(stub.calls) == 1


