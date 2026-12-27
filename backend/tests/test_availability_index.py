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
from app.media_requests import _type_matches
from app.models import User
from app.routers.requests import (
    _AvailabilityIndex,
    _matches_title,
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
async def test_find_user_download_reuses_supplied_telemetry(db: Session, viewer: User, monkeypatch):
    """Passing telemetry in must skip re-assembling it from the upstreams."""
    from app.config import settings
    from app.integrations.qbittorrent import qbittorrent

    monkey_url = "http://qbittorrent-unused:8080"
    monkeypatch.setattr(settings, "qbittorrent_url", monkey_url)
    monkeypatch.setattr(qbittorrent, "base_url", monkey_url)
    monkeypatch.setattr(qbittorrent, "username", None)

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


def test_single_word_title_does_not_collide_with_sequels():
    """Single-word titles must not match sequels like 'Dune: Part Two' or 'The Matrix Reloaded'."""
    assert _matches_title("Dune", "Dune: Part Two") is False
    assert _matches_title("Dune", "Dune 2") is False
    assert _matches_title("The Matrix", "The Matrix Reloaded") is False
    assert _matches_title("Avatar", "Avatar: The Way of Water") is False

    # Years, episode/season markers, and release tags remain valid matches.
    assert _matches_title("Dune", "Dune (2021)") is True
    assert _matches_title("Dune", "Dune 2021") is True
    assert _matches_title("Dune", "Dune.2021.1080p.BluRay.x264-GROUP") is True
    assert _matches_title("Severance", "Severance - S02E01") is True
    assert _matches_title("You", "You - S04E01") is True
    assert _matches_title("You", "You - S04 (8 episodes)") is True
    assert _matches_title("You", "You - Season 2") is True

    index = _build()
    assert index.has("Dune", year=2021, media_type="movie") is False
    assert index.has("Dune", media_type="movie") is False
    assert index.has("Dune: Part Two", year=2024, media_type="movie") is True


def test_short_title_episode_suffix_lookup():
    """Short titles (< 4 chars) with episode/season suffixes must resolve in _AvailabilityIndex."""
    from app.routers.requests import _strip_episode_suffix

    assert _strip_episode_suffix("You - S04E01") == "You"
    assert _strip_episode_suffix("You - S04 (8 episodes)") == "You"
    assert _strip_episode_suffix("You (8 episodes)") == "You"
    assert _strip_episode_suffix("You - Season 2") == "You"

    index = _AvailabilityIndex()
    index.add(
        "You",
        2018,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=342764,
        poster="https://img/you.jpg",
    )

    assert index.has("You - S04E01", media_type="show") is True
    assert index.in_library("You - S04E01", media_type="show") is True
    assert index.get_monitored("You - S04E01", media_type="show") is True
    assert index.get_metadata("You - S04E01", media_type="show")["tvdb_id"] == 342764
    assert index.has("You - S04 (8 episodes)", media_type="show") is True
    assert index.has("You - Season 2", media_type="show") is True


@pytest.mark.asyncio
async def test_canonical_tmdb_and_tvdb_id_lookups_and_fallback():
    """Canonical IDs resolve before title matching and fall back cleanly when absent."""
    index = _AvailabilityIndex()
    index.add(
        "Dune",
        2021,
        "movie",
        has_file=False,
        monitored=True,
        tmdb_id=438631,
        poster="https://img/dune1.jpg",
    )
    index.add(
        "Dune: Part Two",
        2024,
        "movie",
        has_file=True,
        monitored=True,
        tmdb_id=693134,
        poster="https://img/dune2.jpg",
    )
    index.add(
        "You",
        2018,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=342764,
        poster="https://img/you.jpg",
    )

    # Canonical TMDB ID resolves exact entry even if title differs or is empty.
    assert index.in_library("Dune", media_type="movie", tmdb_id=438631) is True
    assert index.has("Dune", media_type="movie", tmdb_id=438631) is False
    assert index.has("", media_type="movie", tmdb_id=693134) is True
    assert index.get_metadata("", media_type="movie", tmdb_id=693134)["poster"] == "https://img/dune2.jpg"
    assert index.get_monitored("", media_type="movie", tmdb_id=438631) is True

    # Canonical TVDB ID resolves show.
    assert index.has("Completely Different Alias", media_type="show", tvdb_id=342764) is True
    assert index.get_metadata("Alias", media_type="show", tvdb_id=342764)["tvdb_id"] == 342764

    # Unknown ID falls back to title + year without error.
    assert index.has("Dune: Part Two", year=2024, media_type="movie", tmdb_id=999999) is True
    assert index.has("Unknown Film", year=2024, media_type="movie", tmdb_id=999999) is False

    # is_media_available_on_server forwards canonical IDs.
    assert (
        await is_media_available_on_server(
            title="",
            media_type="movie",
            index=index,
            tmdb_id=693134,
        )
        is True
    )
    assert (
        await is_media_available_on_server(
            title="",
            media_type="show",
            index=index,
            tvdb_id=342764,
        )
        is True
    )


def test_per_season_get_monitored_and_fallback():
    """get_monitored honors parent series monitored flag, Sonarr season flags, and fallbacks."""
    index = _AvailabilityIndex()
    index.add(
        "Severance",
        2022,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=371980,
        seasons=[
            {"seasonNumber": 1, "monitored": True},
            {"seasonNumber": 2, "monitored": False},
        ],
    )
    index.add(
        "Sherlock",
        2010,
        "show",
        has_file=True,
        monitored=False,
        tvdb_id=176941,
    )
    index.add(
        "Dark",
        2017,
        "show",
        has_file=True,
        monitored=False,
        tvdb_id=334824,
        seasons=[
            {"seasonNumber": 1, "monitored": True},
            {"seasonNumber": 2, "monitored": False},
        ],
    )
    index.add(
        "Andor",
        2022,
        "show",
        has_file=True,
        monitored=None,
        tvdb_id=393189,
        seasons=[
            {"seasonNumber": 1, "monitored": True},
            {"seasonNumber": 2, "monitored": False},
        ],
    )

    assert index.get_monitored("Severance", year=2022, media_type="show", season=1) is True
    assert index.get_monitored("Severance", year=2022, media_type="show", season=2) is False
    # Unlisted or non-numeric season falls back to series-level monitored (True).
    assert index.get_monitored("Severance", year=2022, media_type="show", season=3) is True
    assert index.get_monitored("Severance", year=2022, media_type="show", season="bad") is True  # type: ignore[arg-type]
    # No season requested uses series-level monitored.
    assert index.get_monitored("Severance", year=2022, media_type="show") is True
    # Canonical ID lookup also checks season flag.
    assert index.get_monitored("", media_type="show", season=2, tvdb_id=371980) is False
    # Series without seasons payload falls back to series-level monitored (False).
    assert index.get_monitored("Sherlock", year=2010, media_type="show", season=1) is False

    # Unmonitored parent series overrides monitored season flags for both title and ID lookups.
    assert index.get_monitored("Dark", year=2017, media_type="show", season=1) is False
    assert index.get_monitored("Dark", year=2017, media_type="show", season=2) is False
    assert index.get_monitored("Dark", year=2017, media_type="show", season=3) is False
    assert index.get_monitored("Dark", year=2017, media_type="show", season="bad") is False  # type: ignore[arg-type]
    assert index.get_monitored("Dark", year=2017, media_type="show") is False
    assert index.get_monitored("", media_type="show", season=1, tvdb_id=334824) is False

    # Unknown parent monitored (None) is not coerced to False; season flags apply when present.
    assert index.get_monitored("Andor", year=2022, media_type="show", season=1) is True
    assert index.get_monitored("Andor", year=2022, media_type="show", season=2) is False
    assert index.get_monitored("", media_type="show", season=1, tvdb_id=393189) is True
    assert index.get_monitored("Andor", year=2022, media_type="show", season=3) is None
    assert index.get_monitored("Andor", year=2022, media_type="show") is None


def test_series_and_per_season_completeness_in_index():
    """_AvailabilityIndex distinguishes playable files (`has`) from series/season completeness (`is_complete`)."""
    index = _AvailabilityIndex()
    index.add(
        "Severance",
        2022,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=371980,
        is_complete=False,
        seasons=[
            {
                "seasonNumber": 1,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "episodeCount": 9, "totalEpisodeCount": 9},
            },
            {
                "seasonNumber": 2,
                "monitored": True,
                "statistics": {"episodeFileCount": 2, "episodeCount": 10, "totalEpisodeCount": 10},
            },
            {
                "seasonNumber": 3,
                "monitored": True,
                "statistics": {"episodeFileCount": 0, "episodeCount": 0, "totalEpisodeCount": 8},
            },
        ],
    )
    index.add(
        "Chernobyl",
        2019,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=360893,
        is_complete=True,
    )
    index.add("Dune: Part Two", 2024, "movie", has_file=True, tmdb_id=693134)
    index.add("Dune: Messiah", 2026, "movie", has_file=False, tmdb_id=999111)

    # Partial show: playable file exists, but series is not complete.
    assert index.has("Severance", year=2022, media_type="show") is True
    assert index.is_complete("Severance", year=2022, media_type="show") is False
    assert index.is_complete("Severance", year=2022, media_type="show", season=1) is True
    assert index.is_complete("Severance", year=2022, media_type="show", season=2) is False
    assert index.is_complete("Severance", year=2022, media_type="show", season=3) is False
    # Unlisted season falls back to series-level completeness (False).
    assert index.is_complete("Severance", year=2022, media_type="show", season=4) is False
    # Canonical TVDB lookup respects season completeness.
    assert index.is_complete("", media_type="show", season=1, tvdb_id=371980) is True
    assert index.is_complete("", media_type="show", season=2, tvdb_id=371980) is False

    # Complete show and binary movie behavior.
    assert index.is_complete("Chernobyl", year=2019, media_type="show") is True
    assert index.is_complete("Dune: Part Two", year=2024, media_type="movie") is True
    assert index.is_complete("Dune: Messiah", year=2026, media_type="movie") is False


@pytest.mark.asyncio
async def test_build_availability_index_populates_series_and_season_completeness(monkeypatch):
    """build_availability_index derives completeness from existing Sonarr statistics without extra calls."""
    from app.integrations.arr import radarr, sonarr
    from app.routers.requests import build_availability_index

    build_availability_index.cache_clear()

    async def fake_movies():
        return [{"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "hasFile": True, "monitored": True}]

    async def fake_series():
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "episodeCount": 19, "totalEpisodeCount": 19},
                "seasons": [
                    {
                        "seasonNumber": 1,
                        "monitored": True,
                        "statistics": {"episodeFileCount": 9, "episodeCount": 9},
                    },
                    {
                        "seasonNumber": 2,
                        "monitored": True,
                        "statistics": {"episodeFileCount": 0, "episodeCount": 10},
                    },
                ],
            },
            {
                "title": "Chernobyl",
                "year": 2019,
                "tvdbId": 360893,
                "monitored": True,
                "statistics": {"episodeFileCount": 5, "episodeCount": 5, "totalEpisodeCount": 5},
                "seasons": [
                    {
                        "seasonNumber": 1,
                        "monitored": True,
                        "statistics": {"episodeFileCount": 5, "episodeCount": 5},
                    }
                ],
            },
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)

    index = await build_availability_index()
    assert index.has("Severance", year=2022, media_type="show") is True
    assert index.is_complete("Severance", year=2022, media_type="show") is False
    assert index.is_complete("Severance", year=2022, media_type="show", season=1) is True
    assert index.is_complete("Severance", year=2022, media_type="show", season=2) is False
    assert index.is_complete("Chernobyl", year=2019, media_type="show") is True
    assert index.is_complete("Oppenheimer", year=2023, media_type="movie") is True


@pytest.mark.asyncio
async def test_is_media_complete_skips_plex_fallback_for_incomplete_sonarr_show(monkeypatch):
    """Incomplete Sonarr shows must not fall back to Plex (which matches partial shows on disk)."""
    from app.integrations.plex import plex
    from app.routers.requests import is_media_complete_on_server

    plex_calls: list[str] = []

    async def fake_search(query: str, limit: int = 5):
        plex_calls.append(query)
        return [
            {"title": "Severance", "year": 2022, "media_type": "show"},
            {"title": "Unmanaged Show", "year": 2020, "media_type": "show"},
        ]

    monkeypatch.setattr(plex, "base_url", "http://plex-test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(plex, "search", fake_search)

    index = _AvailabilityIndex()
    index.add(
        "Severance",
        2022,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=371980,
        is_complete=False,
        seasons=[
            {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 9, "episodeCount": 9}},
            {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "episodeCount": 10}},
        ],
    )

    # Playable check still returns True (for Plex deep links).
    assert await is_media_available_on_server("Severance", 2022, "show", index=index) is True

    # Completeness check returns False and NEVER consults Plex for a Sonarr-managed incomplete show.
    assert await is_media_complete_on_server("Severance", 2022, "show", index=index) is False
    assert await is_media_complete_on_server("Severance", 2022, "show", index=index, season=2) is False
    assert plex_calls == []

    # Complete season returns True without consulting Plex.
    assert await is_media_complete_on_server("Severance", 2022, "show", index=index, season=1) is True
    assert plex_calls == []

    # Unmanaged show not in Sonarr still falls back to Plex.
    assert await is_media_complete_on_server("Unmanaged Show", 2020, "show", index=index) is True
    assert plex_calls == ["Unmanaged Show"]


def test_multi_position_id_hits_preserve_is_complete_vs_first_position_semantics():
    """Multi-position ID hits use any(...) in is_complete/_match and id_positions[0] in get_monitored/get_metadata."""
    index = _AvailabilityIndex()
    index.add(
        "Severance",
        2022,
        "show",
        has_file=False,
        monitored=False,
        tvdb_id=555001,
        poster="https://img/first-show.jpg",
        is_complete=False,
    )
    index.add(
        "Severance Duplicate",
        2022,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=555001,
        poster="https://img/second-show.jpg",
        is_complete=True,
    )

    assert index.is_complete("", media_type="show", tvdb_id=555001) is True
    assert index.has("", media_type="show", tvdb_id=555001) is True
    assert index.in_library("", media_type="show", tvdb_id=555001) is True
    assert index.get_monitored("", media_type="show", tvdb_id=555001) is False
    assert index.get_metadata("", media_type="show", tvdb_id=555001)["poster"] == "https://img/first-show.jpg"

    index.add(
        "Dune",
        2021,
        "movie",
        has_file=False,
        monitored=True,
        tmdb_id=438631,
        poster="https://img/first-movie.jpg",
        is_complete=False,
    )
    index.add(
        "Dune Remux",
        2021,
        "movie",
        has_file=True,
        monitored=False,
        tmdb_id=438631,
        poster="https://img/second-movie.jpg",
        is_complete=True,
    )

    assert index.is_complete("", media_type="movie", tmdb_id=438631) is True
    assert index.has("", media_type="movie", tmdb_id=438631) is True
    assert index.get_monitored("", media_type="movie", tmdb_id=438631) is True
    assert index.get_metadata("", media_type="movie", tmdb_id=438631)["poster"] == "https://img/first-movie.jpg"


def test_exact_over_fuzzy_title_tie_breaking_when_monitored_is_none():
    """Exact title matches beat earlier fuzzy matches and preserve monitored=None on matched rows."""
    # Exact match with monitored=True beats earlier fuzzy match with monitored=None.
    idx_exact_true = _AvailabilityIndex()
    idx_exact_true.add(
        "Dark Knight Extended",
        2008,
        "movie",
        has_file=True,
        monitored=None,
        tmdb_id=101,
        poster="https://img/fuzzy.jpg",
        is_complete=False,
    )
    idx_exact_true.add(
        "Dark Knight",
        2008,
        "movie",
        has_file=True,
        monitored=True,
        tmdb_id=102,
        poster="https://img/exact.jpg",
        is_complete=True,
    )
    assert idx_exact_true.get_monitored("Dark Knight", year=2008, media_type="movie") is True
    assert idx_exact_true.get_metadata("Dark Knight", year=2008, media_type="movie")["tmdb_id"] == 102
    assert idx_exact_true.is_complete("Dark Knight", year=2008, media_type="movie") is True

    # Exact match with monitored=None still beats earlier fuzzy match with monitored=True.
    idx_exact_none = _AvailabilityIndex()
    idx_exact_none.add("Dark Knight Extended", 2008, "movie", has_file=True, monitored=True)
    idx_exact_none.add("Dark Knight", 2008, "movie", has_file=True, monitored=None)
    assert idx_exact_none.get_monitored("Dark Knight", year=2008, media_type="movie") is None

    # When only fuzzy matches exist and the first fuzzy match has monitored=None,
    # get_monitored preserves that first match's None rather than falling through to later rows.
    idx_fuzzy_none = _AvailabilityIndex()
    idx_fuzzy_none.add("Dark Knight Extended", 2008, "movie", has_file=True, monitored=None)
    idx_fuzzy_none.add("Dark Knight Remastered", 2008, "movie", has_file=True, monitored=True)
    assert idx_fuzzy_none.get_monitored("Dark Knight", year=2008, media_type="movie") is None


