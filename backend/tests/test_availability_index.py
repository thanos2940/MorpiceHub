"""The availability index and the de-duplicated telemetry lookup.

`/requests/me` is polled, and for every row it used to scan the whole Radarr
and Sonarr library. The index has to stay honest about what counts as a match
while doing far less work, so the first test here checks it against the matcher
it replaced rather than against hand-picked expectations.
"""

from __future__ import annotations

import pytest
import respx
from sqlmodel import Session

from app.integrations.downloads import find_user_download
from app.models import User
from app.routers.requests import (
    _AvailabilityIndex,
    _matches_title,
    _type_matches,
    is_media_available_on_server,
)

LIBRARY = [
    ("Dune: Part Two", 2024, "movie"),
    ("The Matrix", 1999, "movie"),
    ("Her", 2013, "movie"),
    ("Oppenheimer", 2023, "movie"),
    ("Avatar", 2009, "movie"),
    ("Severance", 2022, "show"),
    ("Sherlock", 2010, "show"),
    ("The Room", 2003, "movie"),
    ("Fair Game", 2010, "movie"),
    ("Split", 2016, "movie"),
]

QUERIES = [
    "Dune Part Two",
    "Dune.Part.Two.2024.1080p.WEBRip.x264",
    "The Matrix",
    "Her",
    "Tar",
    "Air",
    "It",
    "The",
    "Severance - S02E01",
    "Nonexistent Film",
    "Oppenheimer",
]


def _build(entries=LIBRARY) -> _AvailabilityIndex:
    index = _AvailabilityIndex()
    for title, year, media_type in entries:
        index.add(title, year, media_type)
    return index


def test_index_agrees_with_the_matcher_it_replaced():
    """The narrowing must be lossless: same verdict, fewer comparisons.

    Every branch of `_matches_title` that returns True needs a shared word, so
    skipping rows with no word in common cannot lose a match. This pins that.
    """
    index = _build()

    for query in QUERIES:
        scanned = any(
            _type_matches(None, media_type) and _matches_title(query, title)
            for title, _year, media_type in LIBRARY
        )
        assert index.has(query) is scanned, f"disagreement on {query!r}"


def test_index_respects_media_type():
    index = _build()
    assert index.has("Severance", media_type="show") is True
    assert index.has("Severance", media_type="movie") is False
    # Sonarr says "series" where Plex says "show"; both must resolve.
    assert index.has("Severance", media_type="series") is True


def test_index_respects_year_when_given():
    index = _build()
    assert index.has("The Matrix", year=1999) is True
    assert index.has("The Matrix", year=2000) is True  # a year either side is fine
    assert index.has("The Matrix", year=2021) is False


def test_index_ignores_entries_with_no_usable_words():
    index = _AvailabilityIndex()
    index.add("", 2024, "movie")
    index.add("   ", None, "movie")
    assert len(index) == 0
    assert index.has("anything") is False


@pytest.mark.asyncio
async def test_empty_index_falls_through_to_plex(monkeypatch):
    """A failed library fetch must degrade to a Plex lookup, not to a rebuild."""
    calls: list[str] = []

    async def fake_search(query: str, limit: int = 5):
        calls.append(query)
        return [{"title": "Hand Added Film", "year": 2011, "media_type": "movie"}]

    from app.integrations.plex import plex

    monkeypatch.setattr(plex, "base_url", "http://plex-test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(plex, "search", fake_search)

    found = await is_media_available_on_server(
        title="Hand Added Film",
        year=2011,
        media_type="movie",
        index=_AvailabilityIndex(),
    )

    assert found is True
    assert calls == ["Hand Added Film"], "should ask Plex exactly once"


@pytest.mark.asyncio
async def test_index_hit_never_touches_plex(monkeypatch):
    async def explode(query: str, limit: int = 5):
        raise AssertionError("Plex must not be consulted for a title *arr already has")

    from app.integrations.plex import plex

    monkeypatch.setattr(plex, "base_url", "http://plex-test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(plex, "search", explode)

    assert await is_media_available_on_server(
        title="Dune Part Two", year=2024, media_type="movie", index=_build()
    ) is True


@pytest.mark.asyncio
@respx.mock
async def test_find_user_download_reuses_supplied_telemetry(db: Session, viewer: User):
    """Passing telemetry in must skip re-assembling it from the upstreams."""
    from app.config import settings
    from app.integrations.qbittorrent import qbittorrent

    monkey_url = "http://qbittorrent-unused:8080"
    settings.qbittorrent_url = monkey_url
    qbittorrent.base_url = monkey_url
    qbittorrent.username = None

    # Deliberately unmocked: any upstream call at all would raise here.
    telemetry = {
        "available": True,
        "downloads": [
            {
                "hash": "abc",
                "name": "Dune Part Two (2024)",
                "title": "Dune Part Two (2024)",
                "progress": 42.0,
                "state": "downloading",
            }
        ],
    }

    match = await find_user_download(viewer, "Dune Part Two", telemetry=telemetry)

    assert match is not None
    assert match["hash"] == "abc"
