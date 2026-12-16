"""Binding an *arr queue record to the torrent behind it.

This used to be a substring test over every torrent in the client for every
queue record: quadratic on a seeding library, and loose enough that a record
for "Dune" bound itself to a torrent for "Dune Part Two" — reporting another
download's progress, ETA and stuck verdict under the wrong request.
"""

import pytest

from app.integrations.downloads import _TorrentIndex

TORRENTS = [
    {"hash": "aaa", "name": "Dune.Part.Two.2024.2160p.UHD.BluRay.x265-FLUX"},
    {"hash": "bbb", "name": "Dune.1984.1080p.BluRay.x264-GROUP"},
    {"hash": "ccc", "name": "Severance.S02E01.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX"},
    {"hash": "ddd", "name": "The.Matrix.1999.1080p.BluRay.x264-AMIABLE"},
]


def _index() -> _TorrentIndex:
    return _TorrentIndex(TORRENTS)


def test_download_id_wins_and_is_case_insensitive():
    assert _index().match({"downloadId": "CCC"})["hash"] == "ccc"


def test_full_title_matches_its_release():
    assert _index().match({"title": "Dune Part Two"})["hash"] == "aaa"


def test_a_short_title_does_not_capture_a_longer_one():
    """The regression this index exists for."""
    assert _index().match({"title": "Dune"})["hash"] == "bbb"


def test_bare_title_still_matches_a_release_carrying_a_year():
    assert _index().match({"title": "The Matrix"})["hash"] == "ddd"


def test_a_remake_does_not_bind_to_the_original():
    index = _TorrentIndex([{"hash": "old", "name": "Dune.1984.1080p.BluRay.x264"}])
    assert index.match({"title": "Dune (2021)"}) is None


def test_a_series_record_does_not_bind_to_one_episode():
    assert _index().match({"title": "Severance"}) is None


def test_unrelated_titles_do_not_match():
    assert _index().match({"title": "Completely Unrelated Film"}) is None


def test_a_record_without_a_title_or_id_matches_nothing():
    assert _index().match({}) is None


def test_torrents_without_names_or_hashes_are_tolerated():
    index = _TorrentIndex([{"hash": "x"}, {"name": "Dune.1984.1080p"}, {}])
    assert index.match({"downloadId": "x"})["hash"] == "x"
    assert index.match({"title": "Dune"})["name"] == "Dune.1984.1080p"


def test_lazy_token_index_skips_tokenization_on_init_and_hash_or_exact_title_matches(monkeypatch):
    """Regression: _TorrentIndex must not eagerly tokenize torrents or tokenize on hash/exact-title hits."""
    from app.integrations import downloads as dl_mod

    calls: list[str] = []
    orig = dl_mod._title_tokens_for_match

    def spy(text: str):
        calls.append(text)
        return orig(text)

    monkeypatch.setattr(dl_mod, "_title_tokens_for_match", spy)

    index = _TorrentIndex(TORRENTS)
    assert index._by_token is None
    assert calls == []

    # Hash match performs zero tokenization.
    assert index.match({"downloadId": "AAA"})["hash"] == "aaa"
    assert index._by_token is None
    assert calls == []

    # Exact title match (case-insensitive) performs zero tokenization.
    assert index.match({"title": "the.matrix.1999.1080p.bluray.x264-amiable"})["hash"] == "ddd"
    assert index._by_token is None
    assert calls == []


def test_lazy_token_index_builds_once_and_reuses_for_multiple_fuzzy_lookups(monkeypatch):
    """First fuzzy fallback builds _by_token once; subsequent fallbacks reuse it."""
    from app.integrations import downloads as dl_mod

    calls: list[str] = []
    orig = dl_mod._title_tokens_for_match

    def spy(text: str):
        calls.append(text)
        return orig(text)

    monkeypatch.setattr(dl_mod, "_title_tokens_for_match", spy)

    index = _TorrentIndex(TORRENTS)
    assert index._by_token is None

    # First fuzzy fallback tokenizes the query + each named torrent once.
    first = index.match({"title": "Dune Part Two"})
    assert first is not None and first["hash"] == "aaa"
    assert index._by_token is not None
    assert len(calls) == 1 + len(TORRENTS)

    # Second fuzzy fallback only tokenizes the new query, never re-tokenizing torrents.
    calls.clear()
    second = index.match({"title": "The Matrix"})
    assert second is not None and second["hash"] == "ddd"
    assert calls == ["The Matrix"]


@pytest.mark.asyncio
async def test_get_filtered_download_telemetry_skips_torrents_and_index_when_no_authorized_records(
    viewer, monkeypatch
):
    """Empty or unauthorized *arr queues must skip get_all_torrents_summary and _TorrentIndex."""
    from unittest.mock import AsyncMock

    from app.integrations import downloads as dl_mod
    from app.integrations.arr import radarr, sonarr
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    torrents_spy = AsyncMock(side_effect=AssertionError("get_all_torrents_summary should not be called"))
    transfer_mock = AsyncMock(return_value={"connection_status": "connected"})

    class _ForbidIndex:
        def __init__(self, *args, **kwargs):
            raise AssertionError("_TorrentIndex should not be instantiated")

    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", torrents_spy)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", transfer_mock)
    monkeypatch.setattr(dl_mod, "_TorrentIndex", _ForbidIndex)
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value={3}))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value={3}))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    # Case 1: completely empty queues.
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    telemetry = await dl_mod.get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is True
    assert telemetry["downloads"] == []
    assert telemetry["connection_status"] == "connected"
    assert torrents_spy.await_count == 0

    # Case 2: queue has records belonging only to another user (tag 9 != viewer's tag 3).
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(
            return_value=[
                {
                    "id": 1,
                    "title": "Other.Users.Movie.2024.1080p",
                    "downloadId": "other-hash",
                    "status": "downloading",
                    "movie": {"id": 10, "title": "Other Users Movie", "year": 2024, "tags": [9]},
                }
            ]
        ),
    )
    telemetry = await dl_mod.get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is True
    assert telemetry["downloads"] == []
    assert telemetry["connection_status"] == "connected"
    assert torrents_spy.await_count == 0


@pytest.mark.asyncio
async def test_get_filtered_download_telemetry_empty_queue_preserves_qb_error_status_and_reason(
    viewer, monkeypatch
):
    """Even when queues are empty, qBittorrent transfer errors still surface connection_status and reason."""
    from unittest.mock import AsyncMock

    from app.integrations import downloads as dl_mod
    from app.integrations.arr import radarr, sonarr
    from app.integrations.base import IntegrationError
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(qbittorrent, "base_url", "http://qb-test:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    torrents_spy = AsyncMock(side_effect=AssertionError("get_all_torrents_summary should not be called"))

    class _ForbidIndex:
        def __init__(self, *args, **kwargs):
            raise AssertionError("_TorrentIndex should not be instantiated")

    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "connection refused")),
    )
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", torrents_spy)
    monkeypatch.setattr(dl_mod, "_TorrentIndex", _ForbidIndex)
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value={3}))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value={3}))

    telemetry = await dl_mod.get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is True
    assert telemetry["downloads"] == []
    assert telemetry["connection_status"] == "unknown"
    assert telemetry["reason"] == "qBittorrent is not responding"
    assert "qbittorrent" in telemetry["degraded"]
    assert torrents_spy.await_count == 0

