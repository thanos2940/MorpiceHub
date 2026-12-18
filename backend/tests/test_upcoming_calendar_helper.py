"""Unit tests for the shared upcoming & recent calendar helper in app.media_requests."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app import media_requests
from app.integrations.base import IntegrationError


def _configure_all_clients(monkeypatch) -> None:
    monkeypatch.setattr(type(media_requests.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(media_requests.radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(media_requests.sonarr), "configured", property(lambda self: True))


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_missing_title_fallback_modes(monkeypatch):
    _configure_all_clients(monkeypatch)

    monkeypatch.setattr(media_requests.plex, "get_recently_added", AsyncMock(return_value=[]))
    monkeypatch.setattr(media_requests.radarr, "get_calendar", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        media_requests.sonarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                {
                    "series": {},
                    "title": None,
                    "seasonNumber": 1,
                    "episodeNumber": 1,
                    "airDateUtc": "2026-12-20T00:00:00Z",
                    "hasFile": False,
                    "monitored": True,
                },
                {
                    "series": {},
                    "title": "Standalone Episode Title",
                    "seasonNumber": 1,
                    "episodeNumber": 2,
                    "airDate": "2026-12-21",
                    "hasFile": True,
                    "monitored": False,
                },
            ]
        ),
    )

    res_unknown = await media_requests.fetch_upcoming_and_recent(
        days=14,
        limit=12,
        include_recent=True,
        include_upcoming=True,
        missing_title_fallback="Unknown",
    )
    assert res_unknown["shows_upcoming"][0]["title"] == "Unknown"
    assert res_unknown["shows_upcoming"][0]["episode_title"] is None
    assert res_unknown["shows_upcoming"][1]["title"] == "Standalone Episode Title"
    assert res_unknown["shows_upcoming"][1]["release_date"] == "2026-12-21"

    res_none = await media_requests.fetch_upcoming_and_recent(
        days=14,
        limit=12,
        include_recent=True,
        include_upcoming=True,
        missing_title_fallback=None,
    )
    assert res_none["shows_upcoming"][0]["title"] is None
    assert res_none["upcoming"][0]["title"] is None
    assert res_none["shows_upcoming"][1]["title"] == "Standalone Episode Title"


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_normalization_and_sorting(monkeypatch):
    _configure_all_clients(monkeypatch)

    monkeypatch.setattr(
        media_requests.plex,
        "get_recently_added",
        AsyncMock(return_value=[{"title": "Dune: Part Two", "media_type": "movie", "year": 2024}]),
    )
    monkeypatch.setattr(
        media_requests.radarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                "not-a-dict",
                {
                    "title": "Undated Movie",
                    "year": 2026,
                    "tmdbId": 100,
                    "hasFile": False,
                    "monitored": True,
                },
                {
                    "title": "Cinema Movie",
                    "year": 2026,
                    "tmdbId": 101,
                    "inCinemas": "2026-12-25T00:00:00Z",
                    "hasFile": False,
                    "monitored": True,
                },
                {
                    "title": "Physical Movie",
                    "year": 2026,
                    "tmdbId": 102,
                    "physicalRelease": "2026-12-19T00:00:00Z",
                    "inCinemas": "2026-12-01T00:00:00Z",
                    "hasFile": True,
                    "monitored": True,
                },
                {
                    "title": "Digital Movie",
                    "year": 2026,
                    "tmdbId": 103,
                    "digitalRelease": "2026-12-15T00:00:00Z",
                    "physicalRelease": "2026-12-28T00:00:00Z",
                    "hasFile": False,
                    "monitored": False,
                },
            ]
        ),
    )
    monkeypatch.setattr(
        media_requests.sonarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                None,
                {
                    "series": {"title": "Severance", "year": 2022, "tvdbId": 555},
                    "title": "Hello, Ms. Cobel",
                    "seasonNumber": 2,
                    "episodeNumber": 1,
                    "airDateUtc": "2026-12-18T00:00:00Z",
                    "airDate": "2026-12-17",
                    "hasFile": True,
                    "monitored": True,
                },
            ]
        ),
    )

    res = await media_requests.fetch_upcoming_and_recent(days=21, limit=5)

    assert res["degraded"] == {}
    assert res["recently_added"] == [{"title": "Dune: Part Two", "media_type": "movie", "year": 2024}]
    assert len(res["movies_upcoming"]) == 4
    assert len(res["shows_upcoming"]) == 1
    assert [entry["title"] for entry in res["upcoming"]] == [
        "Digital Movie",
        "Severance",
        "Physical Movie",
        "Cinema Movie",
        "Undated Movie",
    ]
    assert res["shows_upcoming"][0]["release_date"] == "2026-12-18T00:00:00Z"
    assert res["shows_upcoming"][0]["tvdb_id"] == 555


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_partial_service_failures(monkeypatch):
    _configure_all_clients(monkeypatch)

    monkeypatch.setattr(
        media_requests.plex,
        "get_recently_added",
        AsyncMock(side_effect=IntegrationError("plex", "HTTP 503: unavailable", status_code=503)),
    )
    monkeypatch.setattr(
        media_requests.radarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                {
                    "title": "Nosferatu",
                    "year": 2024,
                    "digitalRelease": "2026-12-20T00:00:00Z",
                    "hasFile": False,
                    "monitored": True,
                }
            ]
        ),
    )
    monkeypatch.setattr(
        media_requests.sonarr,
        "get_calendar",
        AsyncMock(side_effect=RuntimeError("sonarr timeout")),
    )

    res = await media_requests.fetch_upcoming_and_recent()

    assert res["recently_added"] == []
    assert len(res["movies_upcoming"]) == 1
    assert res["shows_upcoming"] == []
    assert [e["title"] for e in res["upcoming"]] == ["Nosferatu"]
    assert "plex" in res["degraded"]
    assert "sonarr" in res["degraded"]
    assert "radarr" not in res["degraded"]


@pytest.mark.asyncio
async def test_fetch_upcoming_and_recent_include_filters(monkeypatch):
    _configure_all_clients(monkeypatch)

    plex_mock = AsyncMock(return_value=[{"title": "Recent Film"}])
    radarr_mock = AsyncMock(
        return_value=[{"title": "Upcoming Film", "digitalRelease": "2026-12-22T00:00:00Z"}]
    )
    sonarr_mock = AsyncMock(
        return_value=[{"series": {"title": "Upcoming Show"}, "airDate": "2026-12-23"}]
    )

    monkeypatch.setattr(media_requests.plex, "get_recently_added", plex_mock)
    monkeypatch.setattr(media_requests.radarr, "get_calendar", radarr_mock)
    monkeypatch.setattr(media_requests.sonarr, "get_calendar", sonarr_mock)

    recent_only = await media_requests.fetch_upcoming_and_recent(
        limit=7, include_recent=True, include_upcoming=False
    )
    assert recent_only["recently_added"] == [{"title": "Recent Film"}]
    assert recent_only["upcoming"] == []
    assert recent_only["movies_upcoming"] == []
    assert recent_only["shows_upcoming"] == []
    assert recent_only["degraded"] == {}
    plex_mock.assert_awaited_once_with(limit=7)
    radarr_mock.assert_not_awaited()
    sonarr_mock.assert_not_awaited()

    plex_mock.reset_mock()
    upcoming_only = await media_requests.fetch_upcoming_and_recent(
        days=30, include_recent=False, include_upcoming=True
    )
    assert upcoming_only["recently_added"] == []
    assert [e["title"] for e in upcoming_only["upcoming"]] == ["Upcoming Film", "Upcoming Show"]
    assert upcoming_only["degraded"] == {}
    plex_mock.assert_not_awaited()
    radarr_mock.assert_awaited_once_with(days=30)
    sonarr_mock.assert_awaited_once_with(days=30)
