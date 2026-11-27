"""Binding an *arr queue record to the torrent behind it.

This used to be a substring test over every torrent in the client for every
queue record: quadratic on a seeding library, and loose enough that a record
for "Dune" bound itself to a torrent for "Dune Part Two" — reporting another
download's progress, ETA and stuck verdict under the wrong request.
"""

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
