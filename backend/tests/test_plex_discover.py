"""Unit tests for PlexDiscoverClient item parsing and watchlist write error handling."""

from __future__ import annotations

import httpx
import pytest

from app.integrations import base as base_module
from app.integrations.base import IntegrationError
from app.integrations.plex_discover import PlexDiscoverClient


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
