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
    qbittorrent.base_url = None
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


def test_public_config_names_the_owner_without_discord_details(client: TestClient, monkeypatch):
    monkeypatch.setattr(settings, "discord_webhook_url", "https://discord.com/api/webhooks/1/x")
    monkeypatch.setattr(settings, "owner_display_name", "Thanos")

    data = client.get("/api/config").json()

    assert data["owner_name"] == "Thanos"
    assert not any("discord" in key for key in data)


# ---------------------------------------------------------------------------
# Hardening regressions: delay, importing, outage fallback, severity, restarts
# ---------------------------------------------------------------------------


def test_arr_delay_is_not_classified_as_client_offline():
    delay_record = {
        "status": "delay",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "queued",
    }
    assert health.diagnose_arr_record(delay_record) is None
    assert health.diagnose(identity="delay-1", arr_record=delay_record) is None

    offline_record = {
        "status": "downloadClientUnavailable",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "queued",
    }
    assert health.diagnose_arr_record(offline_record) == (health.CLIENT_OFFLINE, None)


def test_reason_severity_ranks_hard_failures_ahead_of_soft_reasons():
    hard = [
        health.NO_SPACE,
        health.PERMISSIONS,
        health.CLIENT_OFFLINE,
        health.IMPORT_FAILED,
        health.DOWNLOAD_ERROR,
        health.UNKNOWN,
    ]
    soft = [
        health.NO_SEEDS,
        health.STALLED,
        health.NO_METADATA,
        health.PAUSED,
        health.IMPORT_STUCK,
    ]
    for h in hard:
        for s in soft:
            assert health.reason_severity(h) < health.reason_severity(s)
    for s in soft:
        assert health.reason_severity(s) < health.reason_severity(None)


def test_qbittorrent_v5_stopped_dl_triggers_paused_diagnosis():
    parsed = qbittorrent._parse_torrent({**TORRENT_HEALTHY, "state": "stoppedDL", "dlspeed": 0})
    assert parsed["state"] == "paused"
    assert health.diagnose_torrent(parsed) == (health.PAUSED, "stoppedDL")


@pytest.mark.parametrize("tracked_state", ["importing", "importPending"])
@pytest.mark.asyncio
@respx.mock
async def test_importing_items_stay_visible_during_grace(viewer: User, tracked_state: str):
    """Finishing items remain visible with state='importing' during the IMPORT_STUCK grace window."""
    record = radarr_record(
        tracked_state=tracked_state,
        status="completed",
    )
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(
        torrents=[TORRENT_DUNE_SEEDING],
        radarr_queue=[record],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["stuck_count"] == 0
    assert len(telemetry["downloads"]) == 1
    item = telemetry["downloads"][0]
    assert item["title"] == "Dune: Part Two (2024)"
    assert item["state"] == "importing"
    assert item["stuck"] is False


@pytest.mark.parametrize("tracked_state", ["importing", "importPending"])
@respx.mock
def test_requests_me_does_not_regress_importing_item_to_queued(
    as_viewer: TestClient, db: Session, viewer: User, tracked_state: str
):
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

    record = radarr_record(tracked_state=tracked_state, status="completed")
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], radarr_queue=[record])
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    data = as_viewer.get("/api/requests/me").json()
    row = next(r for r in data["requests"] if "Dune" in r["title"])
    assert row["status"] == "importing"


@pytest.mark.parametrize("tracked_state", ["importing", "importPending"])
@respx.mock
def test_requests_me_synthetic_download_emits_importing_status(
    as_viewer: TestClient, viewer: User, tracked_state: str
):
    """Unmatched active downloads in the import phase emit status='importing' on synthetic dl-* rows."""
    record = radarr_record(tracked_state=tracked_state, status="completed")
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], radarr_queue=[record])
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    data = as_viewer.get("/api/requests/me").json()
    row = next(r for r in data["requests"] if r["id"].startswith("dl-") and "Dune" in r["title"])
    assert row["status"] == "importing"


@pytest.mark.asyncio
@respx.mock
async def test_qbittorrent_outage_fallback_keeps_healthy_downloads_and_excludes_delay(viewer: User):
    import httpx

    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(
        side_effect=httpx.ConnectError("Connection refused")
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(
        side_effect=httpx.ConnectError("Connection refused")
    )

    delay_movie = radarr_record(download_id="DELAY-1", status="delay", tracked_state="queued")
    delay_movie["trackedDownloadStatus"] = "ok"
    delay_movie["statusMessages"] = []
    delay_movie["movie"] = {"id": 99, "title": "Delayed Movie", "year": 2025, "tags": [VIEWER_TAG_ID]}
    delay_movie["title"] = "Delayed.Movie.2025.1080p"

    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(
        200, json={"records": [delay_movie]}
    )
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": [sonarr_record(download_id="HASH-SEVERANCE")]}
    )
    for base in (MOCK_RADARR_URL, MOCK_SONARR_URL):
        respx.get(f"{base}/api/v3/tag").respond(
            200,
            json=[{"id": VIEWER_TAG_ID, "label": "pulsarr-nikos"}],
        )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["reason"] == "qBittorrent is not responding"
    assert telemetry["stuck_count"] == 0
    assert len(telemetry["downloads"]) == 1
    item = telemetry["downloads"][0]
    assert item["title"] == "Severance - S02E01"
    assert item["state"] == "downloading"
    assert item["progress"] == 40.0


@pytest.mark.asyncio
@respx.mock
async def test_unconfigured_qbittorrent_keeps_healthy_arr_downloads(viewer: User, monkeypatch):
    monkeypatch.setattr(qbittorrent, "base_url", None)
    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(200, json={"records": []})
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": [sonarr_record(download_id="HASH-SEVERANCE")]}
    )
    for base in (MOCK_RADARR_URL, MOCK_SONARR_URL):
        respx.get(f"{base}/api/v3/tag").respond(
            200,
            json=[{"id": VIEWER_TAG_ID, "label": "pulsarr-nikos"}],
        )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert len(telemetry["downloads"]) == 1
    assert telemetry["downloads"][0]["title"] == "Severance - S02E01"
    assert telemetry["downloads"][0]["state"] == "downloading"


@pytest.mark.asyncio
@respx.mock
async def test_season_pack_surfaces_worst_severity_over_first_flagged_episode(viewer: User):
    """Episode 1 in grace-suppressed IMPORT_STUCK must not hide NO_SPACE on episode 2."""
    ep1 = sonarr_record(download_id="HASH-SEVERANCE")
    ep1["id"] = 201
    ep1["episode"] = {"seasonNumber": 2, "episodeNumber": 1}
    ep1["status"] = "completed"
    ep1["trackedDownloadState"] = "importPending"
    ep1["trackedDownloadStatus"] = "ok"
    ep1["statusMessages"] = []

    ep2 = sonarr_record(download_id="HASH-SEVERANCE")
    ep2["id"] = 202
    ep2["episode"] = {"seasonNumber": 2, "episodeNumber": 2}
    ep2["status"] = "completed"
    ep2["trackedDownloadState"] = "importBlocked"
    ep2["trackedDownloadStatus"] = "warning"
    ep2["statusMessages"] = [
        {"title": "x", "messages": ["Not enough free space to import Severance"]}
    ]

    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], sonarr_queue=[ep1, ep2])

    telemetry = await get_filtered_download_telemetry(viewer)

    assert len(telemetry["downloads"]) == 1
    item = telemetry["downloads"][0]
    assert item["stuck"] is True
    assert item["stuck_reason"] == health.NO_SPACE
    assert item["needs_owner"] is True


def test_restart_safe_grace_anchoring_uses_upstream_timestamps():
    import time
    from datetime import UTC, datetime, timedelta

    now = int(time.time())

    # 1. NO_SEEDS / STALLED use last_activity (not added_on) so a torrent that ran
    #    for an hour before stalling still gets its full grace window.
    recently_stalled = qbittorrent._parse_torrent(
        {
            **TORRENT_NO_SEEDS,
            "added_on": now - 7200,
            "last_activity": now - 60,
        }
    )
    assert health.diagnose(identity="anchor-recent", torrent=recently_stalled) is None

    # 2. After restart (_tracker.reset()), an old last_activity past grace reports immediately.
    health._tracker.reset()
    long_stalled = qbittorrent._parse_torrent(
        {
            **TORRENT_NO_SEEDS,
            "added_on": now - 7200,
            "last_activity": now - (health.GRACE_SECONDS[health.NO_SEEDS] + 120),
        }
    )
    verdict = health.diagnose(identity="anchor-old", torrent=long_stalled)
    assert verdict is not None
    assert verdict["reason"] == health.NO_SEEDS
    assert verdict["stuck_for_seconds"] >= health.GRACE_SECONDS[health.NO_SEEDS] + 100

    # 3. NO_METADATA anchors to added_on.
    health._tracker.reset()
    old_meta = qbittorrent._parse_torrent(
        {
            **TORRENT_NO_SEEDS,
            "state": "metaDL",
            "added_on": now - (health.GRACE_SECONDS[health.NO_METADATA] + 60),
        }
    )
    meta_verdict = health.diagnose(identity="anchor-meta", torrent=old_meta)
    assert meta_verdict is not None
    assert meta_verdict["reason"] == health.NO_METADATA
    assert meta_verdict["stuck_for_seconds"] >= health.GRACE_SECONDS[health.NO_METADATA]

    # 4. IMPORT_STUCK anchors only to torrent completion_on, never Arr added (grab time).
    health._tracker.reset()
    import_rec = {
        "status": "completed",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "importPending",
    }
    old_done_torrent = qbittorrent._parse_torrent(
        {
            **TORRENT_DUNE_SEEDING,
            "completion_on": now - (health.GRACE_SECONDS[health.IMPORT_STUCK] + 90),
        }
    )
    imp_verdict = health.diagnose(
        identity="anchor-imp-torrent",
        torrent=old_done_torrent,
        arr_record=import_rec,
    )
    assert imp_verdict is not None
    assert imp_verdict["reason"] == health.IMPORT_STUCK
    assert imp_verdict["stuck_for_seconds"] >= health.GRACE_SECONDS[health.IMPORT_STUCK]

    health._tracker.reset()
    added_iso = (
        datetime.now(UTC)
        - timedelta(seconds=health.GRACE_SECONDS[health.IMPORT_STUCK] + 90)
    ).strftime("%Y-%m-%dT%H:%M:%SZ")
    imp_arr_verdict = health.diagnose(
        identity="anchor-imp-arr",
        torrent=None,
        arr_record={**import_rec, "added": added_iso},
    )
    assert imp_arr_verdict is None
    assert "anchor-imp-arr" in health._tracker._seen
    reason, first_seen, last_seen = health._tracker._seen["anchor-imp-arr"]
    assert reason == health.IMPORT_STUCK
    assert last_seen - first_seen < 5.0

    # 5. Future / skewed timestamps clamp initial elapsed to 0.0 (staying in grace).
    health._tracker.reset()
    future_stalled = qbittorrent._parse_torrent(
        {
            **TORRENT_NO_SEEDS,
            "last_activity": now + 3600,
        }
    )
    assert health.diagnose(identity="anchor-future", torrent=future_stalled) is None


@pytest.mark.parametrize(
    ("size", "sizeleft", "expected"),
    [
        (1000, 995, 0.5),
        (1000, 990, 1.0),
        (1000, 500, 50.0),
        (0, 0, 0.0),
        (1000, 1500, 0.0),
        (1000, -50, 100.0),
    ],
)
def test_item_from_record_computes_exact_percentage_without_double_scaling(
    size: int, sizeleft: int, expected: float
):
    from app.integrations.downloads import _item_from_record

    item = _item_from_record(
        {
            "title": "Dune.Part.Two.2024.1080p",
            "downloadId": "HASH-TEST",
            "size": size,
            "sizeleft": sizeleft,
            "status": "downloading",
        }
    )
    assert item["progress"] == expected


# ---------------------------------------------------------------------------
# Queue-fallback diagnosis in GET /api/requests/me
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("tracked_state", ["importing", "importPending"])
@respx.mock
def test_requests_me_queue_fallback_importing_respects_grace_window(
    as_viewer: TestClient, db: Session, viewer: User, monkeypatch, tracked_state: str
):
    """Queue-fallback RequestAudit and watchlist rows stay 'downloading' during grace, then turn 'stuck'."""
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("viewer-token")
    db.add(viewer)
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune: Part Two",
            media_type="movie",
            result="submitted",
        )
    )
    db.commit()

    async def empty_telemetry(_user):
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-sev",
            }
        ]

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", empty_telemetry)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    movie_rec = radarr_record(
        download_id="HASH-DUNE-FALLBACK",
        tracked_state=tracked_state,
        status="completed",
    )
    movie_rec["trackedDownloadStatus"] = "ok"
    movie_rec["statusMessages"] = []

    show_rec = sonarr_record(download_id="HASH-SEV-FALLBACK", status="completed")
    show_rec["trackedDownloadStatus"] = "ok"
    show_rec["trackedDownloadState"] = tracked_state
    show_rec["statusMessages"] = []

    mock_upstreams(torrents=[], radarr_queue=[movie_rec], sonarr_queue=[show_rec])
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    # Within IMPORT_STUCK grace window -> both report importing with no stuck_reason.
    first = as_viewer.get("/api/requests/me").json()["requests"]
    dune = next(r for r in first if r["title"] == "Dune: Part Two")
    sev = next(r for r in first if r["id"] == "wl-rk-sev")

    assert dune["status"] == "importing"
    assert dune["stuck_reason"] is None
    assert sev["status"] == "importing"
    assert sev["stuck_reason"] is None

    # Tracker identities must use lowercase downloadId (matching downloads.py).
    for ident in ("hash-dune-fallback", "hash-sev-fallback"):
        assert ident in health._tracker._seen
        reason, first_seen, last_seen = health._tracker._seen[ident]
        health._tracker._seen[ident] = (
            reason,
            first_seen - health.GRACE_SECONDS[health.IMPORT_STUCK] - 5,
            last_seen,
        )

    # Past IMPORT_STUCK grace window -> both report stuck with import_stuck and stuck_for_seconds.
    second = as_viewer.get("/api/requests/me").json()["requests"]
    dune_after = next(r for r in second if r["title"] == "Dune: Part Two")
    sev_after = next(r for r in second if r["id"] == "wl-rk-sev")

    assert dune_after["status"] == "stuck"
    assert dune_after["stuck_reason"] == health.IMPORT_STUCK
    assert isinstance(dune_after["stuck_for_seconds"], int)
    assert dune_after["stuck_for_seconds"] >= health.GRACE_SECONDS[health.IMPORT_STUCK]

    assert sev_after["status"] == "stuck"
    assert sev_after["stuck_reason"] == health.IMPORT_STUCK
    assert isinstance(sev_after["stuck_for_seconds"], int)
    assert sev_after["stuck_for_seconds"] >= health.GRACE_SECONDS[health.IMPORT_STUCK]


@respx.mock
def test_requests_me_queue_fallback_multi_episode_and_admin_stuck_detail(
    client: TestClient, db: Session, viewer: User, owner: User, monkeypatch
):
    """Multi-episode queue fallback reports worst Arr failure immediately and scopes stuck_detail to admins."""
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit
    from app.security import COOKIE_NAME, encrypt_token, issue_session

    raw_movie_err = "No files found are eligible for import in /mnt/movies/Dune"
    raw_show_err = "Not enough free space to import /mnt/tv/Severance"

    for u in (viewer, owner):
        u.plex_token_encrypted = encrypt_token(f"token-{u.username}")
        db.add(u)
        db.add(
            RequestAudit(
                user_id=u.id,
                title="Dune: Part Two",
                media_type="movie",
                result="submitted",
            )
        )
    db.commit()

    async def empty_telemetry(_user):
        return {"available": True, "downloads": []}

    async def fake_watchlist(_token, *, limit=50):
        return [
            {
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "rating_key": "rk-sev",
            }
        ]

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", empty_telemetry)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)

    movie_failed = radarr_record(
        download_id="HASH-DUNE-ERR",
        messages=[raw_movie_err],
        tracked_state="importFailed",
        status="completed",
    )

    ep1_importing = sonarr_record(download_id="HASH-SEV-EP1", status="completed")
    ep1_importing["id"] = 301
    ep1_importing["episode"] = {"seasonNumber": 2, "episodeNumber": 1}
    ep1_importing["trackedDownloadStatus"] = "ok"
    ep1_importing["trackedDownloadState"] = "importPending"
    ep1_importing["statusMessages"] = []

    ep2_no_space = sonarr_record(download_id="HASH-SEV-EP2", status="completed")
    ep2_no_space["id"] = 302
    ep2_no_space["episode"] = {"seasonNumber": 2, "episodeNumber": 2}
    ep2_no_space["trackedDownloadStatus"] = "warning"
    ep2_no_space["trackedDownloadState"] = "importBlocked"
    ep2_no_space["statusMessages"] = [{"title": "x", "messages": [raw_show_err]}]

    mock_upstreams(
        torrents=[],
        radarr_queue=[movie_failed],
        sonarr_queue=[ep1_importing, ep2_no_space],
    )
    respx.get(f"{MOCK_RADARR_URL}/api/v3/movie").respond(200, json=[])
    respx.get(f"{MOCK_SONARR_URL}/api/v3/series").respond(200, json=[])

    # Non-admin sees severe error immediately on both rows, with no stuck_detail key.
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    viewer_rows = client.get("/api/requests/me").json()["requests"]
    v_dune = next(r for r in viewer_rows if r["title"] == "Dune: Part Two")
    v_sev = next(r for r in viewer_rows if r["id"] == "wl-rk-sev")

    assert v_dune["status"] == "stuck"
    assert v_dune["stuck_reason"] == health.IMPORT_FAILED
    assert isinstance(v_dune["stuck_for_seconds"], int)
    assert "stuck_detail" not in v_dune

    assert v_sev["status"] == "stuck"
    assert v_sev["stuck_reason"] == health.NO_SPACE
    assert isinstance(v_sev["stuck_for_seconds"], int)
    assert "stuck_detail" not in v_sev

    # Admin receives stuck_detail on both RequestAudit queue-fallback and watchlist rows.
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    owner_rows = client.get("/api/requests/me").json()["requests"]
    o_dune = next(r for r in owner_rows if r["title"] == "Dune: Part Two")
    o_sev = next(r for r in owner_rows if r["id"] == "wl-rk-sev")

    assert o_dune["status"] == "stuck"
    assert o_dune["stuck_reason"] == health.IMPORT_FAILED
    assert o_dune["stuck_detail"] == raw_movie_err

    assert o_sev["status"] == "stuck"
    assert o_sev["stuck_reason"] == health.NO_SPACE
    assert o_sev["stuck_detail"] == raw_show_err


# ---------------------------------------------------------------------------
# Non-seeding filters in admin summaries & Arr hash-miss fallback telemetry
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_admin_stuck_summary_qbittorrent_only_counts_paused_error_and_missing_files(
    monkeypatch,
):
    """qBittorrent-only admin stuck summary counts paused, error, and missingFiles torrents."""
    import time

    import httpx

    from app.integrations.downloads import get_admin_stuck_downloads_summary

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)

    old_activity = int(time.time()) - (health.GRACE_SECONDS[health.PAUSED] + 120)
    by_filter: dict[str, list[dict]] = {
        "downloading": [TORRENT_HEALTHY],
        "paused": [
            {
                **TORRENT_HEALTHY,
                "hash": "hash-paused",
                "name": "Paused.Movie.2024.1080p",
                "state": "pausedDL",
                "dlspeed": 0,
                "last_activity": old_activity,
            }
        ],
        "errored": [
            {
                **TORRENT_HEALTHY,
                "hash": "hash-error",
                "name": "Errored.Movie.2024.1080p",
                "state": "error",
                "dlspeed": 0,
            },
            {
                **TORRENT_HEALTHY,
                "hash": "hash-missing",
                "name": "Missing.Files.Movie.2024.1080p",
                "state": "missingFiles",
                "dlspeed": 0,
            },
        ],
        "moving": [],
        "checking": [],
    }
    queried_filters: list[str] = []

    def _responder(request: httpx.Request) -> httpx.Response:
        filt = request.url.params.get("filter")
        assert filt in by_filter, f"Unexpected torrents query params: {dict(request.url.params)}"
        queried_filters.append(filt)
        return httpx.Response(200, json=by_filter[filt])

    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)

    summary = await get_admin_stuck_downloads_summary()

    assert summary == {"stuck_count": 3, "needs_owner_count": 3, "degraded": {}}
    assert set(queried_filters) == {"downloading", "paused", "errored", "moving", "checking"}


@pytest.mark.asyncio
@respx.mock
async def test_admin_stuck_summary_hashless_arr_mode_diagnoses_paused_and_errored():
    """Hashless Arr queue records fetch non-seeding torrents and diagnose paused and errored items."""
    import time

    import httpx

    from app.integrations.downloads import get_admin_stuck_downloads_summary

    old_activity = int(time.time()) - (health.GRACE_SECONDS[health.PAUSED] + 120)
    paused_movie_rec = {
        "id": 401,
        "title": "Paused.Movie.2024.1080p.WEB-DL",
        "downloadId": "",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "movie": {"id": 41, "title": "Paused Movie", "year": 2024, "tags": [VIEWER_TAG_ID]},
    }
    errored_show_rec = {
        "id": 402,
        "title": "Broken.Show.S01E01.1080p.WEB-DL",
        "downloadId": "",
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "series": {"id": 42, "title": "Broken Show", "year": 2024, "tags": [VIEWER_TAG_ID]},
        "episode": {"seasonNumber": 1, "episodeNumber": 1},
    }
    healthy_hashed_rec = sonarr_record(download_id="HASH-SEVERANCE")

    by_filter: dict[str, list[dict]] = {
        "downloading": [TORRENT_HEALTHY],
        "paused": [
            {
                **TORRENT_HEALTHY,
                "hash": "hash-paused-arr",
                "name": "Paused.Movie.2024.1080p.WEB-DL",
                "state": "pausedDL",
                "dlspeed": 0,
                "last_activity": old_activity,
            }
        ],
        "errored": [
            {
                **TORRENT_HEALTHY,
                "hash": "hash-errored-arr",
                "name": "Broken.Show.S01E01.1080p.WEB-DL",
                "state": "error",
                "dlspeed": 0,
            }
        ],
        "moving": [],
        "checking": [],
    }
    queried_filters: list[str] = []

    def _responder(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        if "hashes" in params:
            return httpx.Response(200, json=[TORRENT_HEALTHY])
        filt = params.get("filter")
        assert filt in by_filter, f"Unfiltered/seeding query forbidden: {params}"
        queried_filters.append(filt)
        return httpx.Response(200, json=by_filter[filt])

    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(200, json=TRANSFER_DATA)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)
    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(
        200, json={"records": [paused_movie_rec]}
    )
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": [errored_show_rec, healthy_hashed_rec]}
    )

    summary = await get_admin_stuck_downloads_summary()

    assert summary == {"stuck_count": 2, "needs_owner_count": 2, "degraded": {}}
    assert set(queried_filters) == {"downloading", "paused", "errored", "moving", "checking"}


@pytest.mark.asyncio
@respx.mock
async def test_filtered_telemetry_hash_miss_resolves_torrent_by_title_from_non_seeding(
    viewer: User, monkeypatch
):
    """When all_have_hash is True and a hash misses, fallback fetches non-seeding torrents for title match."""
    from unittest.mock import AsyncMock

    import httpx

    unfiltered_spy = AsyncMock(
        side_effect=AssertionError("get_all_torrents_summary must not be called")
    )
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", unfiltered_spy)

    matched_rec = sonarr_record(download_id="HASH-SEVERANCE")
    mismatched_rec = {
        "id": 501,
        "title": "Dune.Part.Two.2024.1080p.WEB-DL-FLUX",
        "downloadId": "STALE-HASH-999",
        "size": 5000000000,
        "sizeleft": 2500000000,
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "statusMessages": [],
        "movie": {"id": 55, "title": "Dune: Part Two", "year": 2024, "tags": [VIEWER_TAG_ID]},
    }
    dune_downloading = {
        "hash": "real-dune-hash",
        "name": "Dune.Part.Two.2024.1080p.WEB-DL-FLUX",
        "progress": 0.62,
        "dlspeed": 10_485_760,
        "upspeed": 0,
        "eta": 300,
        "state": "downloading",
        "size": 5000000000,
        "total_size": 5000000000,
        "downloaded": 3100000000,
        "num_seeds": 20,
        "num_leechs": 3,
    }
    queried_filters: list[str] = []

    def _responder(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        if "hashes" in params:
            # Only hash-severance exists under its Arr downloadId; stale-hash-999 misses.
            return httpx.Response(200, json=[TORRENT_HEALTHY])
        filt = params.get("filter")
        assert filt in {"downloading", "paused", "errored", "moving", "checking"}, (
            f"Unexpected params: {params}"
        )
        queried_filters.append(filt)
        if filt == "downloading":
            return httpx.Response(200, json=[TORRENT_HEALTHY, dune_downloading])
        return httpx.Response(200, json=[])

    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(200, json=TRANSFER_DATA)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)
    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(
        200, json={"records": [mismatched_rec]}
    )
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": [matched_rec]}
    )
    for base in (MOCK_RADARR_URL, MOCK_SONARR_URL):
        respx.get(f"{base}/api/v3/tag").respond(
            200,
            json=[{"id": VIEWER_TAG_ID, "label": "pulsarr-nikos"}],
        )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert unfiltered_spy.await_count == 0
    assert set(queried_filters) == {"downloading", "paused", "errored", "moving", "checking"}
    assert telemetry["available"] is True
    assert telemetry["active_count"] == 2
    by_title = {d["title"]: d for d in telemetry["downloads"]}
    assert "Dune: Part Two (2024)" in by_title
    assert by_title["Dune: Part Two (2024)"]["hash"] == "real-dune-hash"
    assert by_title["Dune: Part Two (2024)"]["progress"] == 62.0
    assert by_title["Dune: Part Two (2024)"]["download_speed"] == 10_485_760


@pytest.mark.asyncio
@respx.mock
async def test_filtered_telemetry_keeps_healthy_arr_record_when_no_torrent_matches(viewer: User):
    """Healthy downloading Arr records stay visible via _item_from_record if no torrent matches."""
    mock_upstreams(
        torrents=[],
        sonarr_queue=[sonarr_record(download_id="MISSING-HASH")],
    )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["stuck_count"] == 0
    assert telemetry["active_count"] == 1
    item = telemetry["downloads"][0]
    assert item["title"] == "Severance - S02E01"
    assert item["state"] == "downloading"
    assert item["progress"] == 40.0
    assert item["download_speed"] == 0
    assert item["stuck"] is False


@pytest.mark.asyncio
@respx.mock
async def test_filtered_telemetry_skips_non_seeding_and_seeding_fetches_when_all_hashes_match(
    viewer: User, monkeypatch
):
    """When every requested hash matches, no non-seeding or unfiltered torrent fetch is performed."""
    from unittest.mock import AsyncMock

    import httpx

    unfiltered_spy = AsyncMock(
        side_effect=AssertionError("get_all_torrents_summary must not be called")
    )
    non_seeding_spy = AsyncMock(
        side_effect=AssertionError("get_non_seeding_torrents_summary must not be called")
    )
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", unfiltered_spy)
    monkeypatch.setattr(qbittorrent, "get_non_seeding_torrents_summary", non_seeding_spy)

    seen_params: list[dict[str, str]] = []

    def _responder(request: httpx.Request) -> httpx.Response:
        params = dict(request.url.params)
        seen_params.append(params)
        return httpx.Response(200, json=[TORRENT_HEALTHY])

    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(200, json=TRANSFER_DATA)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)
    respx.get(f"{MOCK_RADARR_URL}/api/v3/queue").respond(200, json={"records": []})
    respx.get(f"{MOCK_SONARR_URL}/api/v3/queue").respond(
        200, json={"records": [sonarr_record(download_id="HASH-SEVERANCE")]}
    )
    for base in (MOCK_RADARR_URL, MOCK_SONARR_URL):
        respx.get(f"{base}/api/v3/tag").respond(
            200,
            json=[{"id": VIEWER_TAG_ID, "label": "pulsarr-nikos"}],
        )

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["active_count"] == 1
    assert unfiltered_spy.await_count == 0
    assert non_seeding_spy.await_count == 0
    assert seen_params == [{"hashes": "hash-severance"}]


@pytest.mark.parametrize(
    ("raw_state", "expected"),
    [
        ("moving", True),
        ("checkingUP", True),
        ("checkingResumeData", True),
        ("uploading", False),
        ("stalledUP", False),
        ("forcedUP", False),
        ("pausedUP", False),
        ("stoppedUP", False),
    ],
)
def test_is_active_download_at_100_percent_retains_moving_and_checking_excludes_seeding(
    raw_state: str, expected: bool
):
    """At 100%, moving/checkingUP/checkingResumeData stay active while finished/seeding states stay excluded."""
    from app.integrations.downloads import _is_active_download

    parsed = qbittorrent._parse_torrent(
        {
            "hash": f"hash-{raw_state}",
            "name": "Dune.Part.Two.2024.2160p",
            "progress": 1.0,
            "state": raw_state,
        }
    )
    assert parsed["progress"] == 100.0
    assert _is_active_download(parsed) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_state", "expected_state"),
    [
        ("moving", "moving"),
        ("checkingUP", "checking"),
        ("checkingResumeData", "checking"),
    ],
)
@respx.mock
async def test_filtered_telemetry_retains_100_percent_moving_and_checking_torrents(
    viewer: User, raw_state: str, expected_state: str
):
    """A 100% download group stays visible when Arr reports downloading and qBittorrent is moving/checking."""
    radarr_rec = {
        "id": 601,
        "title": "Dune.Part.Two.2024.2160p.UHD.Remux-GROUP",
        "downloadId": "HASH-DUNE-100",
        "size": 50000000000,
        "sizeleft": 0,
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "statusMessages": [],
        "movie": {"id": 55, "title": "Dune: Part Two", "year": 2024, "tags": [VIEWER_TAG_ID]},
    }
    torrent = {
        **TORRENT_DUNE_SEEDING,
        "hash": "hash-dune-100",
        "state": raw_state,
        "progress": 1.0,
        "dlspeed": 0,
        "upspeed": 0,
    }
    mock_upstreams(torrents=[torrent], radarr_queue=[radarr_rec])

    telemetry = await get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["active_count"] == 1
    assert telemetry["stuck_count"] == 0
    item = telemetry["downloads"][0]
    assert item["title"] == "Dune: Part Two (2024)"
    assert item["progress"] == 100.0
    assert item["state"] == expected_state
    assert item["raw_state"] == raw_state
    assert item["stuck"] is False


# ---------------------------------------------------------------------------
# Canonical queue identity, queue_status, and Arr describe summaries
# ---------------------------------------------------------------------------


def test_queue_record_identity_fallback_precedence():
    """queue_record_identity follows: torrent.hash > record.downloadId > queue:{id} > norm_title."""
    rec_with_all = {
        "id": 42,
        "downloadId": "AbCdEf1234",
        "title": "Dune.Part.Two.2024.2160p",
    }
    # 1. Torrent hash wins when present
    assert (
        health.queue_record_identity(rec_with_all, "movie", torrent={"hash": "FfEe0011"})
        == "ffee0011"
    )
    # 2. Matching downloadId yields the exact same key with or without torrent
    assert (
        health.queue_record_identity(rec_with_all, "movie", torrent={"hash": "ABCDEF1234"})
        == health.queue_record_identity(rec_with_all, "movie")
        == "abcdef1234"
    )
    # 3. Without torrent or downloadId, falls back to {media_type}:queue:{id}
    rec_with_id = {"id": 42, "downloadId": "   ", "title": "Dune.Part.Two.2024"}
    assert health.queue_record_identity(rec_with_id, "movie") == "movie:queue:42"
    # 4. Without torrent, downloadId, or id, falls back to {media_type}:{norm_title}
    rec_title_only = {"title": "Severance.S02E02.1080p.WEB-DL-FLUX"}
    assert (
        health.queue_record_identity(rec_title_only, "show")
        == "show:severance s02e02 1080p web dl flux"
    )


@respx.mock
@pytest.mark.asyncio
async def test_all_callers_share_single_stuck_tracker_entry_per_queue_item(viewer: User):
    """arr.py, requests.py, and both downloads.py functions share one _StuckTracker key."""
    from app.integrations.arr import _queue_health_fields
    from app.integrations.downloads import get_admin_stuck_downloads_summary
    from app.routers.requests import _queue_stuck_info

    # Soft failure (import_stuck) so _tracker records and reuses the grace timer
    record = radarr_record(
        download_id="HASH-DUNE-2",
        messages=[],
        tracked_state="importPending",
        status="completed",
    )
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], radarr_queue=[record])

    # 1. arr.py inspects the queue record (no torrent)
    assert _queue_health_fields(record, "movie")["stuck"] is False
    assert list(health._tracker._seen.keys()) == ["hash-dune-2"]

    # 2. requests.py inspects the same record
    assert _queue_stuck_info(record, media_type="movie") is None
    assert list(health._tracker._seen.keys()) == ["hash-dune-2"]

    # 3. downloads.py telemetry (with torrent) inspects the same record
    await get_filtered_download_telemetry(viewer)
    assert list(health._tracker._seen.keys()) == ["hash-dune-2"]

    # 4. downloads.py admin stuck summary inspects the same record
    summary = await get_admin_stuck_downloads_summary()
    assert summary["stuck_count"] == 0
    assert list(health._tracker._seen.keys()) == ["hash-dune-2"]

    # Rewind the single shared timer past the grace window -> all callers see stuck
    reason, first, last = health._tracker._seen["hash-dune-2"]
    health._tracker._seen["hash-dune-2"] = (
        reason,
        first - health.GRACE_SECONDS[health.IMPORT_STUCK] - 1,
        last,
    )
    assert _queue_health_fields(record, "movie")["stuck"] is True
    assert _queue_stuck_info(record, media_type="movie") is not None
    summary_after = await get_admin_stuck_downloads_summary()
    assert summary_after["stuck_count"] == 1


@pytest.mark.parametrize(
    ("record", "expected"),
    [
        (
            {
                "status": "completed",
                "trackedDownloadStatus": "error",
                "trackedDownloadState": "importPending",
                "errorMessage": "",
            },
            "stalled",
        ),
        (
            {
                "status": "failed",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "errorMessage": "",
            },
            "stalled",
        ),
        (
            {
                "status": "error",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "importPending",
                "errorMessage": None,
            },
            "stalled",
        ),
        (
            {
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importing",
                "errorMessage": "",
            },
            "stalled",
        ),
        (
            {
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "errorMessage": "Disk full",
            },
            "stalled",
        ),
        (
            {
                "status": "completed",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "importPending",
                "errorMessage": "",
            },
            "importing",
        ),
        (
            {
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "errorMessage": "",
            },
            "downloading",
        ),
    ],
)
def test_queue_status_surfaces_errors_even_without_error_message(record: dict, expected: str):
    from app.integrations.arr import queue_status

    assert queue_status(record) == expected


@pytest.mark.asyncio
async def test_radarr_describe_surfaces_upgrade_queue_and_selects_worst_record(monkeypatch):
    from app.integrations.arr import RadarrClient

    client = RadarrClient()

    async def fake_lookup(term: str):
        return [{"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134}]

    async def fake_get_by_id(ext_id: int):
        return {
            "id": 55,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": True,
            "sizeOnDisk": 20 * 1_073_741_824,
            "movieFile": {"quality": {"quality": {"name": "WEBDL-1080p"}}},
            "tags": [VIEWER_TAG_ID],
        }

    async def fake_get_queue():
        return [
            {
                "id": 100,
                "movieId": 55,
                "downloadId": "HASH-UPGRADE-OK",
                "title": "Dune.Part.Two.2024.2160p.WEB-DL",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 400,
                "timeleft": "00:10:00",
            },
            {
                "id": 101,
                "movieId": 55,
                "downloadId": "HASH-UPGRADE-FAIL",
                "title": "Dune.Part.Two.2024.2160p.REMUX",
                "status": "completed",
                "trackedDownloadStatus": "error",
                "trackedDownloadState": "importPending",
                "errorMessage": "",
                "statusMessages": [
                    {"title": "Dune", "messages": ["Not enough free space to import"]}
                ],
                "size": 2000,
                "sizeleft": 0,
                "timeleft": None,
            },
        ]

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_by_external_id", fake_get_by_id)
    monkeypatch.setattr(client, "get_queue", fake_get_queue)

    res = await client.describe("Dune: Part Two")
    assert res is not None
    assert res["in_library"] is True
    assert res["available"] is True
    assert "download" in res
    assert res["download"]["status"] == "stalled"
    assert res["download"]["stuck"] is True
    assert res["download"]["stuck_reason"] == health.NO_SPACE


@pytest.mark.asyncio
async def test_sonarr_describe_prioritizes_stuck_episodes_before_ten_item_cap(monkeypatch):
    from app.integrations.arr import SonarrClient

    client = SonarrClient()

    async def fake_lookup(term: str):
        return [{"title": "Severance", "year": 2022, "tvdbId": 371980}]

    async def fake_get_by_id(ext_id: int):
        return {
            "id": 88,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 12, "episodeFileCount": 0, "percentOfEpisodes": 0.0},
            "seasons": [],
            "tags": [VIEWER_TAG_ID],
        }

    # 10 healthy episodes followed by 2 stuck episodes (import_failed at ep 11, no_space at ep 12)
    queue = [
        {
            "id": 200 + ep,
            "seriesId": 88,
            "downloadId": f"HASH-EP-{ep}",
            "title": f"Severance.S02E{ep:02d}",
            "status": "downloading",
            "trackedDownloadStatus": "ok",
            "trackedDownloadState": "downloading",
            "size": 1000,
            "sizeleft": 500,
            "timeleft": "00:05:00",
            "episode": {"seasonNumber": 2, "episodeNumber": ep},
        }
        for ep in range(1, 11)
    ]
    queue.append(
        {
            "id": 211,
            "seriesId": 88,
            "downloadId": "HASH-EP-11",
            "title": "Severance.S02E11",
            "status": "completed",
            "trackedDownloadStatus": "warning",
            "trackedDownloadState": "importBlocked",
            "statusMessages": [{"messages": ["No files found are eligible for import"]}],
            "size": 1000,
            "sizeleft": 0,
            "episode": {"seasonNumber": 2, "episodeNumber": 11},
        }
    )
    queue.append(
        {
            "id": 212,
            "seriesId": 88,
            "downloadId": "HASH-EP-12",
            "title": "Severance.S02E12",
            "status": "completed",
            "trackedDownloadStatus": "error",
            "trackedDownloadState": "importPending",
            "errorMessage": "",
            "statusMessages": [{"messages": ["Not enough free space to import"]}],
            "size": 1000,
            "sizeleft": 0,
            "episode": {"seasonNumber": 2, "episodeNumber": 12},
        }
    )

    async def fake_get_queue():
        return queue

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_by_external_id", fake_get_by_id)
    monkeypatch.setattr(client, "get_queue", fake_get_queue)

    res = await client.describe("Severance")
    assert res is not None
    downloads = res["downloads"]
    assert len(downloads) == 10
    # Worst severity first: ep 12 (no_space, rank 0), then ep 11 (import_failed, rank 3),
    # then healthy episodes 1..8 in original API order.
    assert [d["episode"] for d in downloads] == [12, 11, 1, 2, 3, 4, 5, 6, 7, 8]
    assert downloads[0]["stuck_reason"] == health.NO_SPACE
    assert downloads[0]["status"] == "stalled"
    assert downloads[1]["stuck_reason"] == health.IMPORT_FAILED
    assert all(d["stuck"] is False for d in downloads[2:])


# ---------------------------------------------------------------------------
# Scope-aware tracker and completion-only import anchoring regressions
# ---------------------------------------------------------------------------


def test_import_stuck_arr_only_does_not_backdate_and_upgrades_on_completion_on():
    """Arr-only importPending ignores old grab time; a later combined poll upgrades from completion_on."""
    import time
    from datetime import UTC, datetime, timedelta

    now = int(time.time())
    old_added_iso = (
        datetime.now(UTC)
        - timedelta(seconds=health.GRACE_SECONDS[health.IMPORT_STUCK] + 900)
    ).strftime("%Y-%m-%dT%H:%M:%SZ")
    import_rec = {
        "status": "completed",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "importPending",
        "added": old_added_iso,
    }

    # 1. Arr-only check on a download grabbed 45 min ago stays in grace (no backdating).
    assert health.diagnose(identity="imp-upgrade-grace", arr_record=import_rec) is None
    reason, first_seen, last_seen = health._tracker._seen["imp-upgrade-grace"]
    assert reason == health.IMPORT_STUCK
    assert last_seen - first_seen < 5.0
    assert health._tracker._anchored["imp-upgrade-grace"] is False

    # 2. Combined poll with completion_on 5 minutes ago upgrades the anchor and stays in grace.
    recent_done = qbittorrent._parse_torrent(
        {**TORRENT_DUNE_SEEDING, "completion_on": now - 300}
    )
    assert (
        health.diagnose(
            identity="imp-upgrade-grace",
            torrent=recent_done,
            arr_record=import_rec,
        )
        is None
    )
    _, upgraded_first, upgraded_last = health._tracker._seen["imp-upgrade-grace"]
    assert 290.0 <= (upgraded_last - upgraded_first) <= 310.0
    assert health._tracker._anchored["imp-upgrade-grace"] is True

    # 3. Observation-started IMPORT_STUCK upgrades immediately to stuck when completion_on > 1800s.
    assert health.diagnose(identity="imp-upgrade-stuck", arr_record=import_rec) is None
    stale_done = qbittorrent._parse_torrent(
        {
            **TORRENT_DUNE_SEEDING,
            "completion_on": now - (health.GRACE_SECONDS[health.IMPORT_STUCK] + 120),
        }
    )
    verdict = health.diagnose(
        identity="imp-upgrade-stuck",
        torrent=stale_done,
        arr_record=import_rec,
    )
    assert verdict is not None
    assert verdict["reason"] == health.IMPORT_STUCK
    assert verdict["stuck_for_seconds"] >= health.GRACE_SECONDS[health.IMPORT_STUCK] + 100


@pytest.mark.asyncio
@respx.mock
async def test_torrent_only_enrichment_does_not_clear_active_import_stuck_timer():
    """fetch_targeted_download_enrichment on a 100% torrent leaves Arr IMPORT_STUCK timers intact."""
    from app.integrations.downloads import fetch_targeted_download_enrichment

    import_rec = radarr_record(
        download_id="HASH-DUNE-2",
        messages=[],
        tracked_state="importPending",
        status="completed",
    )
    import_rec["trackedDownloadStatus"] = "ok"
    import_rec["statusMessages"] = []

    # Arr-only check arms IMPORT_STUCK and we advance it to 25 minutes elapsed (still in grace).
    assert health.diagnose(identity="hash-dune-2", arr_record=import_rec) is None
    reason, first_seen, last_seen = health._tracker._seen["hash-dune-2"]
    rewound_first = first_seen - 1500
    health._tracker._seen["hash-dune-2"] = (reason, rewound_first, last_seen)

    # Chat check_media runs targeted torrent-only enrichment on the 100% completed torrent.
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        200, json=[TORRENT_DUNE_SEEDING]
    )
    enriched = await fetch_targeted_download_enrichment(
        [{"_download_id": "HASH-DUNE-2", "title": "Dune: Part Two"}],
        title="Dune: Part Two",
        is_admin=False,
    )
    assert 0 in enriched
    assert enriched[0]["stuck"] is False

    # The active IMPORT_STUCK timer must still be present and untouched.
    assert "hash-dune-2" in health._tracker._seen
    after_reason, after_first, _ = health._tracker._seen["hash-dune-2"]
    assert after_reason == health.IMPORT_STUCK
    assert after_first == rewound_first

    # Advancing the remaining 6 minutes triggers IMPORT_STUCK on schedule.
    health._tracker._seen["hash-dune-2"] = (
        after_reason,
        after_first - 360,
        last_seen,
    )
    verdict = health.diagnose(identity="hash-dune-2", arr_record=import_rec)
    assert verdict is not None
    assert verdict["reason"] == health.IMPORT_STUCK
    assert verdict["stuck_for_seconds"] >= health.GRACE_SECONDS[health.IMPORT_STUCK]


@pytest.mark.parametrize(
    ("torrent_overrides", "expected_reason"),
    [
        ({"state": "stalledDL", "num_seeds": 0, "num_leechs": 0}, health.NO_SEEDS),
        ({"state": "stalledDL", "num_seeds": 0, "num_leechs": 4}, health.STALLED),
        ({"state": "metaDL", "num_seeds": 0, "num_leechs": 0}, health.NO_METADATA),
        ({"state": "pausedDL", "dlspeed": 0}, health.PAUSED),
    ],
)
def test_arr_only_healthy_poll_does_not_clear_torrent_soft_failure_timers(
    torrent_overrides: dict, expected_reason: str
):
    """Healthy Arr-only diagnose calls must not clear active torrent-originated timers."""
    ident = f"split-{expected_reason}"
    stalled_torrent = qbittorrent._parse_torrent({**TORRENT_NO_SEEDS, **torrent_overrides})
    healthy_arr = sonarr_record(download_id=ident.upper())

    # 1. Torrent-only poll arms the soft failure timer.
    assert health.diagnose(identity=ident, torrent=stalled_torrent) is None
    assert ident in health._tracker._seen
    reason, first_seen, last_seen = health._tracker._seen[ident]
    assert reason == expected_reason

    # 2. Arr-only poll sees a healthy downloading queue record -> must NOT clear torrent timer.
    assert health.diagnose(identity=ident, arr_record=healthy_arr) is None
    assert ident in health._tracker._seen
    assert health._tracker._seen[ident][0] == expected_reason
    assert health._tracker._seen[ident][1] == first_seen

    # 3. Rewind past grace and verify the torrent diagnosis fires as expected.
    health._tracker._seen[ident] = (
        reason,
        first_seen - health.GRACE_SECONDS[expected_reason] - 5,
        last_seen,
    )
    verdict = health.diagnose(identity=ident, torrent=stalled_torrent)
    assert verdict is not None
    assert verdict["reason"] == expected_reason


def test_combined_healthy_poll_clears_both_arr_and_torrent_tracker_entries():
    """A combined diagnose call with both arr_record and torrent healthy clears all tracker state."""
    healthy_arr = sonarr_record(download_id="HASH-CLEAR-BOTH")
    healthy_torrent = qbittorrent._parse_torrent(TORRENT_HEALTHY)

    # Clear Arr-originated entry via combined healthy poll.
    import_rec = radarr_record(
        download_id="HASH-CLEAR-ARR",
        messages=[],
        tracked_state="importPending",
        status="completed",
    )
    import_rec["trackedDownloadStatus"] = "ok"
    import_rec["statusMessages"] = []
    assert health.diagnose(identity="hash-clear-arr", arr_record=import_rec) is None
    assert "hash-clear-arr" in health._tracker._seen

    assert (
        health.diagnose(
            identity="hash-clear-arr",
            arr_record=healthy_arr,
            torrent=healthy_torrent,
        )
        is None
    )
    assert "hash-clear-arr" not in health._tracker._seen
    assert "hash-clear-arr" not in health._tracker._sources
    assert "hash-clear-arr" not in health._tracker._anchored

    # Clear torrent-originated entry via combined healthy poll.
    stalled_torrent = qbittorrent._parse_torrent(TORRENT_NO_SEEDS)
    assert health.diagnose(identity="hash-clear-torrent", torrent=stalled_torrent) is None
    assert "hash-clear-torrent" in health._tracker._seen

    assert (
        health.diagnose(
            identity="hash-clear-torrent",
            arr_record=healthy_arr,
            torrent=healthy_torrent,
        )
        is None
    )
    assert "hash-clear-torrent" not in health._tracker._seen
    assert "hash-clear-torrent" not in health._tracker._sources
    assert "hash-clear-torrent" not in health._tracker._anchored


def test_stuck_tracker_prune_clears_source_and_anchor_metadata():
    """TTL pruning removes stale entries from _seen, _sources, and _anchored."""
    tracker = health._StuckTracker()
    tracker.observe("stale-id", health.IMPORT_STUCK, now=100.0, source="arr", anchored=True)
    tracker.observe("fresh-id", health.STALLED, now=100.0 + tracker._TTL, source="torrent")

    tracker.prune(now=100.0 + tracker._TTL + 1.0)

    assert "stale-id" not in tracker._seen
    assert "stale-id" not in tracker._sources
    assert "stale-id" not in tracker._anchored
    assert "fresh-id" in tracker._seen
    assert tracker._sources["fresh-id"] == "torrent"


def test_parse_arr_timeleft_and_item_from_record_eta_and_live_speed():
    """_item_from_record parses valid .NET TimeSpan timeleft, handles bad values, and marks has_live_speed=False."""
    from app.integrations.downloads import _item_from_record, parse_arr_timeleft

    assert parse_arr_timeleft("00:15:30") == 930
    assert parse_arr_timeleft(" 1.02:03:04 ") == 93_784
    assert parse_arr_timeleft("00:05:10.9876543") == 310
    assert parse_arr_timeleft("00:00:00") is None
    assert parse_arr_timeleft("00:00:00.500") is None
    assert parse_arr_timeleft("-00:05:00") is None
    assert parse_arr_timeleft("25:00:00") is None
    assert parse_arr_timeleft("not-a-timespan") is None
    assert parse_arr_timeleft("") is None
    assert parse_arr_timeleft(None) is None
    assert parse_arr_timeleft(120) is None

    valid_item = _item_from_record(
        {
            "downloadId": "ABC123",
            "title": "Severance.S02E01.1080p",
            "status": "downloading",
            "size": 1000,
            "sizeleft": 600,
            "timeleft": "00:15:30.2500000",
        }
    )
    assert valid_item["eta"] == 930
    assert valid_item["eta_human"] == "15m 30s"
    assert valid_item["download_speed"] == 0
    assert valid_item["download_speed_human"] == "0 B/s"
    assert valid_item["has_live_speed"] is False

    for bad_timeleft in ("00:00:00", "-00:01:00", "soon", None):
        bad_item = _item_from_record(
            {
                "downloadId": "BAD123",
                "title": "Severance.S02E02.1080p",
                "status": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "timeleft": bad_timeleft,
            }
        )
        assert bad_item["eta"] is None
        assert bad_item["eta_human"] == "unknown"
        assert bad_item["download_speed"] == 0
        assert bad_item["has_live_speed"] is False


@pytest.mark.asyncio
@respx.mock
async def test_queued_and_paused_arr_records_stay_visible_with_live_speed_flags(viewer: User):
    """is_arr_record_downloading excludes queued/paused, while telemetry keeps them visible and flags has_live_speed."""
    from app.integrations.downloads import (
        is_arr_record_downloading,
        is_arr_record_queued_or_paused,
    )

    queued_rec = radarr_record(download_id="HASH-QUEUED", status="queued", tracked_state="queued")
    queued_rec["trackedDownloadStatus"] = "ok"
    queued_rec["statusMessages"] = []
    queued_rec["movie"] = {"id": 10, "title": "Queued Film", "year": 2025, "tags": [VIEWER_TAG_ID]}
    queued_rec["title"] = "Queued.Film.2025.1080p"
    queued_rec["timeleft"] = "00:20:00"

    paused_rec = radarr_record(download_id="HASH-PAUSED", status="paused", tracked_state="downloading")
    paused_rec["trackedDownloadStatus"] = "ok"
    paused_rec["statusMessages"] = []
    paused_rec["movie"] = {"id": 11, "title": "Paused Film", "year": 2025, "tags": [VIEWER_TAG_ID]}
    paused_rec["title"] = "Paused.Film.2025.1080p"
    paused_rec["timeleft"] = "01:05:00"

    active_rec = sonarr_record(download_id="hash-live-torrent")
    live_torrent = {
        **TORRENT_HEALTHY,
        "hash": "hash-live-torrent",
        "name": "Severance.S02E01.1080p.WEB-DL",
    }

    assert is_arr_record_downloading(queued_rec) is False
    assert is_arr_record_downloading(paused_rec) is False
    assert is_arr_record_downloading(active_rec) is True
    assert is_arr_record_queued_or_paused(queued_rec) is True
    assert is_arr_record_queued_or_paused(paused_rec) is True

    mock_upstreams(
        torrents=[live_torrent],
        radarr_queue=[queued_rec, paused_rec],
        sonarr_queue=[active_rec],
    )

    telemetry = await get_filtered_download_telemetry(viewer)
    by_title = {item["title"]: item for item in telemetry["downloads"]}

    assert set(by_title) == {"Queued Film (2025)", "Paused Film (2025)", "Severance - S02E01"}
    assert by_title["Queued Film (2025)"]["state"] == "queued"
    assert by_title["Queued Film (2025)"]["eta"] == 1200
    assert by_title["Queued Film (2025)"]["eta_human"] == "20m"
    assert by_title["Queued Film (2025)"]["has_live_speed"] is False

    assert by_title["Paused Film (2025)"]["state"] == "paused"
    assert by_title["Paused Film (2025)"]["eta"] == 3900
    assert by_title["Paused Film (2025)"]["eta_human"] == "1h 5m"
    assert by_title["Paused Film (2025)"]["has_live_speed"] is False

    assert by_title["Severance - S02E01"]["state"] == "downloading"
    assert by_title["Severance - S02E01"]["has_live_speed"] is True


@pytest.mark.asyncio
@respx.mock
async def test_get_download_status_omits_zero_speed_and_keeps_eta_for_arr_fallback(
    viewer: User, db
):
    """AI Concierge get_download_status omits synthetic '0 B/s' and keeps Arr ETA when qBittorrent is configured."""
    from app.agent.handlers import ToolContext, _download_widget_item, get_download_status

    rec = sonarr_record(download_id="MISSING-TORRENT-HASH")
    rec["timeleft"] = "00:15:30"

    mock_upstreams(
        torrents=[],
        sonarr_queue=[rec],
    )

    ctx = ToolContext(user=viewer, session=db)
    list_res = await get_download_status(ctx)

    assert list_res["count"] == 1
    assert list_res["active_downloads"][0]["download_speed"] is None
    assert list_res["active_downloads"][0]["eta"] == "15m 30s"
    widget_item = list_res["_widgets"][0]["items"][0]
    assert widget_item["speed"] is None
    assert widget_item["eta"] == "15m 30s"

    query_res = await get_download_status(ctx, query="Severance")
    assert query_res["found"] is True
    assert query_res["download_speed"] is None
    assert query_res["eta"] == "15m 30s"
    assert query_res["_widgets"][0]["items"][0]["speed"] is None
    assert query_res["_widgets"][0]["items"][0]["eta"] == "15m 30s"

    # Direct widget helper also respects per-item has_live_speed=False when qBittorrent is configured
    direct = _download_widget_item(
        {
            "title": "Fallback Movie",
            "progress": 50.0,
            "download_speed_human": "0 B/s",
            "eta_human": "15m 30s",
            "state": "downloading",
            "has_live_speed": False,
        }
    )
    assert direct["speed"] is None
    assert direct["eta"] == "15m 30s"


# ---------------------------------------------------------------------------
# Arr vs. torrent severity-based verdict merging
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("arr_record", "expected_arr_reason"),
    [
        (
            {
                "status": "completed",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "importPending",
            },
            health.IMPORT_STUCK,
        ),
        (
            {
                "status": "paused",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
            },
            health.PAUSED,
        ),
        (
            {
                "status": "downloading",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "downloading",
                "statusMessages": [
                    {"title": "x", "messages": ["The download is stalled with no connections"]}
                ],
            },
            health.NO_SEEDS,
        ),
    ],
)
@pytest.mark.parametrize("raw_qb_state", ["error", "missingFiles"])
def test_diagnose_torrent_download_error_outranks_softer_arr_verdicts(
    arr_record: dict, expected_arr_reason: str, raw_qb_state: str
):
    """Hard torrent DOWNLOAD_ERROR surfaces immediately over grace-buffered soft Arr verdicts."""
    assert health.diagnose_arr_record(arr_record)[0] == expected_arr_reason

    torrent = qbittorrent._parse_torrent(
        {
            **TORRENT_DUNE_SEEDING,
            "state": raw_qb_state,
        }
    )
    identity = f"merge-soft-{expected_arr_reason}-{raw_qb_state}"
    verdict = health.diagnose(identity=identity, torrent=torrent, arr_record=arr_record)

    assert verdict is not None
    assert verdict["reason"] == health.DOWNLOAD_ERROR
    assert verdict["needs_owner"] is True
    assert verdict["detail"] == raw_qb_state
    assert health._tracker._sources[identity] == health._SOURCE_TORRENT


@pytest.mark.parametrize(
    ("arr_record", "expected_reason", "expected_detail"),
    [
        (
            radarr_record(messages=["Not enough free space to import Dune"]),
            health.NO_SPACE,
            "Not enough free space to import Dune",
        ),
        (
            radarr_record(messages=["Access to the path '/media/movies' is denied"]),
            health.PERMISSIONS,
            "Access to the path '/media/movies' is denied",
        ),
        (
            radarr_record(messages=["Unable to communicate with qBittorrent"]),
            health.CLIENT_OFFLINE,
            "Unable to communicate with qBittorrent",
        ),
        (
            radarr_record(messages=["No files found are eligible for import"]),
            health.IMPORT_FAILED,
            "No files found are eligible for import",
        ),
        (
            radarr_record(messages=["qBittorrent is reporting an error: disk I/O failure"]),
            health.DOWNLOAD_ERROR,
            "qBittorrent is reporting an error: disk I/O failure",
        ),
    ],
)
def test_diagnose_preserves_arr_verdict_when_arr_severity_is_equal_or_higher(
    arr_record: dict, expected_reason: str, expected_detail: str
):
    """Arr wins when its severity rank is better than or equal to torrent DOWNLOAD_ERROR."""
    torrent = qbittorrent._parse_torrent({**TORRENT_DUNE_SEEDING, "state": "missingFiles"})
    identity = f"merge-hard-{expected_reason}"
    verdict = health.diagnose(identity=identity, torrent=torrent, arr_record=arr_record)

    assert verdict is not None
    assert verdict["reason"] == expected_reason
    assert verdict["detail"] == expected_detail
    assert health._tracker._sources[identity] == health._SOURCE_ARR


@pytest.mark.parametrize("tracked_state", ["importPending", "importing"])
@pytest.mark.asyncio
@respx.mock
async def test_telemetry_surfaces_missing_files_immediately_without_importing_state(
    viewer: User, owner: User, tracked_state: str
):
    """A 100% missingFiles torrent with an importing Arr record surfaces immediately as error."""
    missing_torrent = {**TORRENT_DUNE_SEEDING, "state": "missingFiles"}
    record = radarr_record(tracked_state=tracked_state, status="completed")
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(torrents=[missing_torrent], radarr_queue=[record])

    viewer_telemetry = await get_filtered_download_telemetry(viewer)
    assert viewer_telemetry["stuck_count"] == 1
    assert viewer_telemetry["needs_owner_count"] == 1
    assert len(viewer_telemetry["downloads"]) == 1
    viewer_item = viewer_telemetry["downloads"][0]
    assert viewer_item["stuck"] is True
    assert viewer_item["stuck_reason"] == health.DOWNLOAD_ERROR
    assert viewer_item["needs_owner"] is True
    assert viewer_item["state"] == "error"
    assert "stuck_detail" not in viewer_item

    owner_telemetry = await get_filtered_download_telemetry(owner)
    assert owner_telemetry["downloads"][0]["stuck_detail"] == "missingFiles"


@pytest.mark.asyncio
@respx.mock
async def test_telemetry_does_not_overwrite_state_to_importing_on_arr_download_error(viewer: User):
    """An Arr DOWNLOAD_ERROR on an importing record must not overwrite torrent state to 'importing'."""
    record = radarr_record(
        tracked_state="importPending",
        status="completed",
        messages=["qBittorrent is reporting an error"],
    )
    mock_upstreams(torrents=[TORRENT_DUNE_SEEDING], radarr_queue=[record])

    telemetry = await get_filtered_download_telemetry(viewer)
    assert telemetry["stuck_count"] == 1
    item = telemetry["downloads"][0]
    assert item["stuck"] is True
    assert item["stuck_reason"] == health.DOWNLOAD_ERROR
    assert item["state"] != "importing"


@pytest.mark.asyncio
@respx.mock
async def test_admin_stuck_summary_counts_missing_files_with_import_pending_on_first_poll():
    """get_admin_stuck_downloads_summary counts 100% missingFiles + importPending immediately."""
    from app.integrations.downloads import get_admin_stuck_downloads_summary

    missing_torrent = {**TORRENT_DUNE_SEEDING, "state": "missingFiles"}
    record = radarr_record(tracked_state="importPending", status="completed")
    record["trackedDownloadStatus"] = "ok"
    record["statusMessages"] = []

    mock_upstreams(torrents=[missing_torrent], radarr_queue=[record])

    summary = await get_admin_stuck_downloads_summary()
    assert summary["stuck_count"] == 1
    assert summary["needs_owner_count"] == 1
    assert summary["degraded"] == {}




