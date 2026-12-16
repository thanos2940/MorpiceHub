"""Stuck-download detection: classification, grace periods, and visibility.

The interesting cases are the ones the old client-first pipeline could not see
at all — a torrent that finished seeding while Radarr refused to import it.
"""

from __future__ import annotations

import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.config import settings
from app.integrations import download_health as health
from app.integrations.arr import radarr, sonarr
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.qbittorrent import qbittorrent
from app.models import User

MOCK_QB_URL = "http://qbittorrent-test:8080"
MOCK_RADARR_URL = "http://radarr-test:7878"
MOCK_SONARR_URL = "http://sonarr-test:8989"

VIEWER_TAG_ID = 3
OTHER_TAG_ID = 9

TRANSFER_DATA = {"connection_status": "connected", "dl_info_speed": 0, "up_info_speed": 262144}

#: Finished downloading, now seeding — invisible as a problem from qBittorrent.
TORRENT_DUNE_SEEDING = {
    "hash": "hash-dune-2",
    "name": "Dune.Part.Two.2024.2160p.UHD.Remux-GROUP",
    "progress": 1.0,
    "dlspeed": 0,
    "upspeed": 262144,
    "eta": 8640000,
    "state": "stalledUP",
    "size": 50000000000,
    "total_size": 50000000000,
    "downloaded": 50000000000,
    "num_seeds": 4,
    "num_leechs": 0,
}

TORRENT_NO_SEEDS = {
    "hash": "hash-rare-doc",
    "name": "Rare.Documentary.1994.720p",
    "progress": 0.12,
    "dlspeed": 0,
    "upspeed": 0,
    "eta": 8640000,
    "state": "stalledDL",
    "size": 2000000000,
    "total_size": 2000000000,
    "downloaded": 240000000,
    "num_seeds": 0,
    "num_leechs": 0,
}

TORRENT_HEALTHY = {
    "hash": "hash-severance",
    "name": "Severance.S02E01.1080p.WEB-DL-FLUX",
    "progress": 0.4,
    "dlspeed": 8388608,
    "upspeed": 0,
    "eta": 600,
    "state": "downloading",
    "size": 4000000000,
    "total_size": 4000000000,
    "downloaded": 1600000000,
    "num_seeds": 30,
    "num_leechs": 5,
}


def radarr_record(
    *,
    tag_id: int = VIEWER_TAG_ID,
    download_id: str = "HASH-DUNE-2",
    messages: list[str] | None = None,
    tracked_state: str = "importBlocked",
    status: str = "completed",
) -> dict:
    return {
        "id": 11,
        "title": "Dune.Part.Two.2024.2160p.UHD.Remux-GROUP",
        "downloadId": download_id,
        "size": 50000000000,
        "sizeleft": 0,
        "status": status,
        "trackedDownloadStatus": "warning",
        "trackedDownloadState": tracked_state,
        "statusMessages": [
            {"title": "Dune.Part.Two.2024", "messages": messages or []},
        ],
        "movie": {"id": 5, "title": "Dune: Part Two", "year": 2024, "tags": [tag_id]},
    }


def sonarr_record(*, download_id: str, status: str = "downloading", messages: list[str] | None = None) -> dict:
    return {
        "id": 21,
        "title": "Severance.S02E01.1080p.WEB-DL-FLUX",
        "downloadId": download_id,
        "size": 4000000000,
        "sizeleft": 2400000000,
        "status": status,
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "statusMessages": [{"title": "x", "messages": messages or []}] if messages else [],
        "series": {"id": 8, "title": "Severance", "year": 2022, "tags": [VIEWER_TAG_ID]},
        "episode": {"seasonNumber": 2, "episodeNumber": 1},
    }


@pytest.fixture(autouse=True)
def wire_services(monkeypatch):
    """Point every client at a mock host and clear all the TTL caches."""
    monkeypatch.setattr(settings, "qbittorrent_url", MOCK_QB_URL)
    monkeypatch.setattr(settings, "qbittorrent_username", None)
    qbittorrent.base_url = MOCK_QB_URL
    qbittorrent.username = None
    qbittorrent._sid = None

    radarr.base_url = MOCK_RADARR_URL
    radarr.api_key = "radarr-key"
    sonarr.base_url = MOCK_SONARR_URL
    sonarr.api_key = "sonarr-key"

    def clear() -> None:
        qbittorrent.get_transfer_info.cache_clear()
        qbittorrent.get_torrents.cache_clear()
        radarr.get_queue.cache_clear()
        radarr.get_tags.cache_clear()
        sonarr.get_queue.cache_clear()
        sonarr.get_tags.cache_clear()
        health._tracker.reset()

    clear()
    yield
    clear()
    radarr.base_url = None
    radarr.api_key = None
    sonarr.base_url = None
    sonarr.api_key = None


def mock_upstreams(
    *,
    torrents: list[dict],
    radarr_queue: list[dict] | None = None,
    sonarr_queue: list[dict] | None = None,
) -> None:
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(200, json=TRANSFER_DATA)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(200, json=torrents)
    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(
        200, json={"records": radarr_queue or []}
    )
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": sonarr_queue or []}
    )
    for base in (MOCK_RADARR_URL, MOCK_SONARR_URL):
        respx.get(f"{base}/api/v3/tag").respond(
            200,
            json=[
                {"id": VIEWER_TAG_ID, "label": "pulsarr-nikos"},
                {"id": OTHER_TAG_ID, "label": "pulsarr-someone-else"},
            ],
        )


# ---------------------------------------------------------------------------
# Classification
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("Not enough free space to import Dune.Part.Two", health.NO_SPACE),
        ("Import failed, no space left on device", health.NO_SPACE),
        ("Access to the path '/data/movies' is denied", health.PERMISSIONS),
        ("No files found are eligible for import in /downloads/dune", health.IMPORT_FAILED),
        ("One or more episodes expected in this release were not imported", health.IMPORT_FAILED),
        ("Unable to parse file name", health.IMPORT_FAILED),
        ("qBittorrent is reporting an error", health.DOWNLOAD_ERROR),
        ("The download is stalled with no connections", health.NO_SEEDS),
        ("Unable to communicate with qBittorrent", health.CLIENT_OFFLINE),
    ],
)
def test_arr_messages_are_classified(message: str, expected: str):
    verdict = health.diagnose_arr_record(radarr_record(messages=[message]))
    assert verdict is not None
    assert verdict[0] == expected
    assert verdict[1] == message


def test_healthy_arr_record_is_not_a_problem():
    record = {
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
    }
    assert health.diagnose_arr_record(record) is None


def test_import_pending_is_import_stuck_not_failure():
    record = {
        "status": "completed",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "importPending",
    }
    assert health.diagnose_arr_record(record) == (health.IMPORT_STUCK, None)


def test_torrent_without_seeds_is_distinguished_from_a_stall():
    parsed_none = qbittorrent._parse_torrent(TORRENT_NO_SEEDS)
    assert health.diagnose_torrent(parsed_none)[0] == health.NO_SEEDS

    parsed_peers = qbittorrent._parse_torrent({**TORRENT_NO_SEEDS, "num_leechs": 6})
    assert health.diagnose_torrent(parsed_peers)[0] == health.STALLED


def test_healthy_torrent_is_not_a_problem():
    assert health.diagnose_torrent(qbittorrent._parse_torrent(TORRENT_HEALTHY)) is None


def test_soft_failures_wait_out_the_grace_period():
    """A torrent that just lost its peers is not worth alarming anyone about."""
    torrent = qbittorrent._parse_torrent(TORRENT_NO_SEEDS)

    assert health.diagnose(identity="t1", torrent=torrent) is None

    # Rewind the first sighting past the grace window.
    reason, first, last = health._tracker._seen["t1"]
    health._tracker._seen["t1"] = (reason, first - health.GRACE_SECONDS[health.NO_SEEDS] - 1, last)

    verdict = health.diagnose(identity="t1", torrent=torrent)
    assert verdict is not None
    assert verdict["reason"] == health.NO_SEEDS
    assert verdict["needs_owner"] is True


def test_hard_failures_are_reported_immediately():
    verdict = health.diagnose(
        identity="t2",
        arr_record=radarr_record(messages=["Not enough free space to import"]),
    )
    assert verdict is not None
    assert verdict["reason"] == health.NO_SPACE
    assert verdict["stuck_for_seconds"] == 0


def test_recovery_clears_the_timer():
    torrent = qbittorrent._parse_torrent(TORRENT_NO_SEEDS)
    health.diagnose(identity="t3", torrent=torrent)
    assert "t3" in health._tracker._seen

    health.diagnose(identity="t3", torrent=qbittorrent._parse_torrent(TORRENT_HEALTHY))
    assert "t3" not in health._tracker._seen


# ---------------------------------------------------------------------------
# Telemetry assembly
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_seeding_torrent_blocked_at_import_is_visible(viewer: User):
    """The case the old pipeline dropped entirely: download done, import refused."""
    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[radarr_record(messages=["Not enough free space to import Dune"])],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["stuck_count"] == 1
    assert telemetry["needs_owner_count"] == 1

    item = telemetry["downloads"][0]
    assert item["title"] == "Dune: Part Two (2024)"
    assert item["stuck"] is True
    assert item["stuck_reason"] == health.NO_SPACE
    assert item["needs_owner"] is True
    assert "storage space" in item["stuck_message"]


@pytest.mark.asyncio
@respx.mock
async def test_queue_record_without_a_torrent_still_reports(viewer: User):
    """The torrent can be long gone; the queue record is what holds the failure."""
    mock_upstreams(
        torrents=[],
        radarr_queue=[
            radarr_record(
                download_id="GONE",
                messages=["No files found are eligible for import in /downloads/dune"],
            )
        ],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["stuck_count"] == 1
    item = telemetry["downloads"][0]
    assert item["stuck_reason"] == health.IMPORT_FAILED
    assert item["progress"] == 100.0
    assert item["download_speed"] == 0


@pytest.mark.asyncio
@respx.mock
async def test_healthy_download_is_listed_but_not_flagged(viewer: User):
    mock_upstreams(
        torrents=[TORRENT_HEALTHY],
        sonarr_queue=[sonarr_record(download_id="HASH-SEVERANCE")],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["stuck_count"] == 0
    item = telemetry["downloads"][0]
    assert item["title"] == "Severance - S02E01"
    assert item["stuck"] is False
    assert item["state"] == "downloading"


@pytest.mark.asyncio
@respx.mock
async def test_someone_elses_stuck_download_stays_hidden(viewer: User):
    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[
            radarr_record(tag_id=OTHER_TAG_ID, messages=["Not enough free space to import"])
        ],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["downloads"] == []
    assert telemetry["stuck_count"] == 0


@pytest.mark.asyncio
@respx.mock
async def test_admin_sees_the_raw_message_and_users_do_not(viewer: User, owner: User):
    raw = "Not enough free space to import /mnt/media/movies/Dune"
    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], radarr_queue=[radarr_record(messages=[raw])])

    as_user = await get_filtered_download_telemetry(viewer)
    assert "stuck_detail" not in as_user["downloads"][0]

    as_admin = await get_filtered_download_telemetry(owner)
    assert as_admin["downloads"][0]["stuck_detail"] == raw


@pytest.mark.asyncio
@respx.mock
async def test_stuck_items_sort_above_healthy_ones(viewer: User):
    mock_upstreams(
        torrents=[TORRENT_HEALTHY, TORRENT_DUNE_SEEDING],
        radarr_queue=[radarr_record(messages=["Not enough free space to import"])],
        sonarr_queue=[sonarr_record(download_id="HASH-SEVERANCE")],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert [d["stuck"] for d in telemetry["downloads"]] == [True, False]


@pytest.mark.asyncio
@respx.mock
async def test_season_pack_reports_as_one_download(viewer: User):
    """Eight episode records behind one torrent are one thing to the reader."""
    episodes = []
    for number in range(1, 4):
        record = sonarr_record(download_id="HASH-SEVERANCE")
        record["id"] = 100 + number
        record["episode"] = {"seasonNumber": 2, "episodeNumber": number}
        record["status"] = "completed"
        record["trackedDownloadState"] = "importFailed"
        record["trackedDownloadStatus"] = "warning"
        record["statusMessages"] = [
            {"title": "x", "messages": ["No files found are eligible for import"]}
        ]
        episodes.append(record)

    mock_upstreams(torrents=[TORRENT_HEALTHY], sonarr_queue=episodes)

    telemetry = await get_filtered_download_telemetry(viewer)

    assert len(telemetry["downloads"]) == 1
    item = telemetry["downloads"][0]
    assert item["title"] == "Severance - S02 (3 episodes)"
    assert item["stuck_reason"] == health.IMPORT_FAILED


# ---------------------------------------------------------------------------
# HTTP surface
# ---------------------------------------------------------------------------


@respx.mock
def test_status_downloads_exposes_stuck_items(as_viewer: TestClient):
    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[radarr_record(messages=["Not enough free space to import"])],
    )

    data = as_viewer.get("/api/status/downloads").json()

    assert data["available"] is True
    assert data["stuck_count"] == 1
    assert data["downloads"][0]["stuck_reason"] == health.NO_SPACE


@respx.mock
def test_requests_me_marks_the_request_stuck(as_viewer: TestClient, db: Session, viewer: User):
    from app.models import RequestAudit

    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune: Part Two",
            media_type="movie",
            result="submitted",
        )
    )
    db.commit()

    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[radarr_record(messages=["Not enough free space to import"])],
    )
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    data = as_viewer.get("/api/requests/me").json()
    row = next(r for r in data["requests"] if "Dune" in r["title"])

    assert row["status"] == "stuck"
    assert row["stuck_reason"] == health.NO_SPACE
    assert row["needs_owner"] is True
    assert isinstance(row["stuck_for_seconds"], int)
    assert "stuck_detail" not in row


@respx.mock
def test_requests_me_exposes_stuck_detail_for_admin(
    as_owner: TestClient, db: Session, owner: User
):
    from app.models import RequestAudit

    raw = "Not enough free space to import /mnt/media/movies/Dune"
    db.add(
        RequestAudit(
            user_id=owner.id,
            title="Dune: Part Two",
            media_type="movie",
            result="submitted",
        )
    )
    db.commit()

    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[radarr_record(messages=[raw])],
    )
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    owner_data = as_owner.get("/api/requests/me").json()
    owner_row = next(r for r in owner_data["requests"] if "Dune" in r["title"])
    assert owner_row["status"] == "stuck"
    assert isinstance(owner_row["stuck_for_seconds"], int)
    assert owner_row["stuck_detail"] == raw


def test_public_config_exposes_the_discord_link(client: TestClient, monkeypatch):
    monkeypatch.setattr(settings, "discord_invite_url", "https://discord.gg/example")
    monkeypatch.setattr(settings, "owner_display_name", "Thanos")

    data = client.get("/api/config").json()

    assert data["discord_invite_url"] == "https://discord.gg/example"
    assert data["owner_name"] == "Thanos"
