"""Privacy and scoping guarantees.

These assert the properties that must hold in code rather than in the prompt:
one user can never read another's activity, and the aggregate view carries no
identity at all.
"""

import pytest

from app.agent.handlers import ToolContext, get_server_load
from app.integrations.tautulli import tautulli

ACTIVITY = {
    "stream_count": "3",
    "stream_count_direct_play": "1",
    "stream_count_transcode": "2",
    "total_bandwidth": 42000,
    "lan_bandwidth": 12000,
    "wan_bandwidth": 30000,
    "sessions": [
        {
            "session_key": "1",
            "user_id": "1001",
            "user": "nikos",
            "friendly_name": "Nikos",
            "media_type": "movie",
            "full_title": "Dune: Part Two",
            "state": "playing",
            "transcode_decision": "transcode",
            "video_decision": "transcode",
            "player": "Chrome",
        },
        {
            "session_key": "2",
            "user_id": "2002",
            "user": "maria",
            "friendly_name": "Maria",
            "media_type": "episode",
            "grandparent_title": "Squid Game",
            "parent_media_index": "2",
            "media_index": "4",
            "title": "Secret",
            "state": "playing",
            "transcode_decision": "transcode",
            "video_decision": "transcode",
            "player": "Apple TV",
        },
        {
            "session_key": "3",
            "user_id": "3003",
            "user": "kostas",
            "friendly_name": "Kostas",
            "media_type": "movie",
            "full_title": "Heat",
            "state": "buffering",
            "transcode_decision": "direct play",
            "player": "Samsung TV",
        },
    ],
}


@pytest.fixture(autouse=True)
def stub_tautulli(monkeypatch):
    async def fake_activity():
        return ACTIVITY

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))


async def test_server_load_leaks_no_identity(viewer, db):
    """No username and no title may survive into the aggregate result."""
    result = await get_server_load(ToolContext(user=viewer, session=db))
    serialised = str(result).lower()

    for name in ("nikos", "maria", "kostas"):
        assert name not in serialised
    for title in ("dune", "squid game", "heat", "secret"):
        assert title not in serialised

    assert result["stream_count"] == 3
    assert result["transcode_count"] == 2
    assert result["buffering_count"] == 1
    assert result["total_bandwidth_mbps"] == 42.0


async def test_sessions_are_scoped_to_the_caller():
    """Asking for one user's sessions must never return another's."""
    sessions = await tautulli.get_user_sessions("1001")
    assert len(sessions) == 1
    assert sessions[0]["title"] == "Dune: Part Two"

    other = await tautulli.get_user_sessions("2002")
    assert len(other) == 1
    assert other[0]["user"] == "Maria"


async def test_unknown_user_sees_nothing():
    assert await tautulli.get_user_sessions("9999") == []


async def test_status_endpoint_is_anonymous(as_viewer):
    response = as_viewer.get("/api/status")
    assert response.status_code == 200
    body = str(response.json()).lower()
    assert "nikos" not in body and "maria" not in body
    assert "dune" not in body


async def test_status_me_returns_only_own_sessions(as_viewer):
    response = as_viewer.get("/api/status/me")
    assert response.status_code == 200
    sessions = response.json()["sessions"]
    assert len(sessions) == 1
    assert sessions[0]["title"] == "Dune: Part Two"


def test_admin_routes_reject_non_admins(as_viewer):
    for path in ("/api/admin/escalations", "/api/admin/users", "/api/admin/requests"):
        assert as_viewer.get(path).status_code == 403


def test_admin_routes_allow_the_owner(as_owner):
    assert as_owner.get("/api/admin/escalations").status_code == 200
    assert as_owner.get("/api/admin/users").status_code == 200


@pytest.mark.asyncio
async def test_downloads_privacy_and_clean_titles(as_viewer, owner, monkeypatch):
    """Users must only see their own downloads (tagged pulsarr-<username>); admins see all; titles must be clean."""
    import respx
    from app.config import settings
    from app.integrations.arr import radarr, sonarr
    from app.integrations.qbittorrent import qbittorrent
    from app.security import COOKIE_NAME, issue_session

    # Configure Radarr and Sonarr
    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "key-radarr")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "key-sonarr")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbittorrent-test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "admin")
    qbittorrent._sid = "test-sid"

    # Radarr tags: 1 = pulsarr-nikos, 2 = pulsarr-thanos
    radarr_tags = [
        {"id": 1, "label": "pulsarr-nikos"},
        {"id": 2, "label": "pulsarr-thanos"},
    ]
    # Radarr queue: Dune has tag 1 (nikos), Gladiator has tag 2 (thanos)
    radarr_queue = {
        "records": [
            {
                "downloadId": "hash-dune-2",
                "title": "Dune.Part.Two.2024.2160p.UHD.Remux-GROUP",
                "movie": {
                    "id": 101,
                    "title": "Dune: Part Two",
                    "year": 2024,
                    "tags": [1],
                },
            },
            {
                "downloadId": "hash-gladiator-2",
                "title": "Gladiator.II.2024.1080p.WEBRip.x264-GROUP",
                "movie": {
                    "id": 102,
                    "title": "Gladiator II",
                    "year": 2024,
                    "tags": [2],
                },
            },
        ]
    }
    qb_torrents = [
        {
            "hash": "hash-dune-2",
            "name": "Dune.Part.Two.2024.2160p.UHD.Remux-GROUP",
            "progress": 0.75,
            "dlspeed": 10485760,
            "upspeed": 0,
            "eta": 300,
            "state": "downloading",
            "size": 40000000000,
            "completed": 30000000000,
            "num_seeds": 40,
            "num_leechs": 5,
        },
        {
            "hash": "hash-gladiator-2",
            "name": "Gladiator.II.2024.1080p.WEBRip.x264-GROUP",
            "progress": 0.50,
            "dlspeed": 5242880,
            "upspeed": 0,
            "eta": 600,
            "state": "downloading",
            "size": 10000000000,
            "completed": 5000000000,
            "num_seeds": 20,
            "num_leechs": 3,
        },
    ]

    with respx.mock:
        respx.get("http://qbittorrent-test:8080/api/v2/transfer/info").respond(
            status_code=200,
            json={"connection_status": "connected", "dl_info_speed": 15728640, "up_info_speed": 0},
        )
        respx.get("http://qbittorrent-test:8080/api/v2/torrents/info").respond(
            status_code=200,
            json=qb_torrents,
        )
        respx.get("http://radarr-test:7878/api/v3/tag").respond(
            status_code=200,
            json=radarr_tags,
        )
        respx.get("http://radarr-test:7878/api/v3/queue").respond(
            status_code=200,
            json=radarr_queue,
        )
        respx.get("http://sonarr-test:8989/api/v3/tag").respond(
            status_code=200,
            json=[],
        )
        respx.get("http://sonarr-test:8989/api/v3/queue").respond(
            status_code=200,
            json={"records": []},
        )

        # Clear cached calls
        radarr.get_tags.cache_clear()
        radarr.get_queue.cache_clear()
        sonarr.get_tags.cache_clear()
        sonarr.get_queue.cache_clear()
        qbittorrent.get_transfer_info.cache_clear()
        qbittorrent.get_torrents.cache_clear()

        # 1. Nikos (viewer) accesses /api/status/downloads
        resp_viewer = as_viewer.get("/api/status/downloads")
        assert resp_viewer.status_code == 200
        data_viewer = resp_viewer.json()

        # Must only see Dune, NEVER Gladiator
        assert data_viewer["active_count"] == 1
        assert len(data_viewer["downloads"]) == 1
        dl = data_viewer["downloads"][0]
        # Clean title check: proper title, no raw release name
        assert dl["name"] == "Dune: Part Two (2024)"
        assert "2160p" not in dl["name"]
        assert "GROUP" not in dl["name"]

        # 2. Thanos (owner/admin) accesses /api/status/downloads
        radarr.get_tags.cache_clear()
        radarr.get_queue.cache_clear()
        qbittorrent.get_transfer_info.cache_clear()
        qbittorrent.get_torrents.cache_clear()

        as_viewer.cookies.set(COOKIE_NAME, issue_session(owner.id))
        resp_owner = as_viewer.get("/api/status/downloads")
        assert resp_owner.status_code == 200
        data_owner = resp_owner.json()

        # Admin sees both downloads with clean titles
        assert data_owner["active_count"] == 2
        titles = [d["name"] for d in data_owner["downloads"]]
        assert "Dune: Part Two (2024)" in titles
        assert "Gladiator II (2024)" in titles
        for t in titles:
            assert "1080p" not in t and "2160p" not in t and "GROUP" not in t


@pytest.mark.asyncio
async def test_check_media_privacy_and_clean_title(viewer, owner, db, monkeypatch):
    """check_media must not leak download status of movies requested by another user."""
    from app.agent.handlers import ToolContext, check_media
    from app.config import settings
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "key-radarr")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "key-sonarr")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbittorrent-test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "admin")
    monkeypatch.setattr(plex, "base_url", None)
    qbittorrent._sid = "test-sid"

    # Radarr tags: 1 = pulsarr-nikos, 2 = pulsarr-thanos
    radarr_tags = [
        {"id": 1, "label": "pulsarr-nikos"},
        {"id": 2, "label": "pulsarr-thanos"},
    ]

    import respx

    with respx.mock:
        respx.get("http://radarr-test:7878/api/v3/tag").respond(
            status_code=200,
            json=radarr_tags,
        )
        respx.get("http://sonarr-test:8989/api/v3/tag").respond(
            status_code=200,
            json=[],
        )
        respx.get("http://sonarr-test:8989/api/v3/series/lookup").respond(
            status_code=200,
            json=[],
        )
        respx.get("http://radarr-test:7878/api/v3/movie/lookup").respond(
            status_code=200,
            json=[
                {
                    "tmdbId": 500,
                    "title": "Gladiator II",
                    "year": 2024,
                    "overview": "Roman arena battle.",
                    "tags": [2],  # Requested by Thanos (tag 2)
                }
            ],
        )
        respx.get("http://radarr-test:7878/api/v3/movie").respond(
            status_code=200,
            json=[
                {
                    "id": 102,
                    "tmdbId": 500,
                    "title": "Gladiator II",
                    "year": 2024,
                    "hasFile": False,
                    "tags": [2],
                }
            ],
        )
        respx.get("http://radarr-test:7878/api/v3/queue").respond(
            status_code=200,
            json={
                "records": [
                    {
                        "movieId": 102,
                        "downloadId": "hash-gladiator-2",
                        "title": "Gladiator.II.2024.1080p.WEBRip.x264-GROUP",
                        "movie": {
                            "id": 102,
                            "title": "Gladiator II",
                            "year": 2024,
                            "tags": [2],
                        },
                    }
                ]
            },
        )
        respx.get("http://sonarr-test:8989/api/v3/queue").respond(
            status_code=200,
            json={"records": []},
        )
        respx.get("http://qbittorrent-test:8080/api/v2/transfer/info").respond(
            status_code=200,
            json={"connection_status": "connected", "dl_info_speed": 5000000, "up_info_speed": 0},
        )
        respx.get("http://qbittorrent-test:8080/api/v2/torrents/info").respond(
            status_code=200,
            json=[
                {
                    "hash": "hash-gladiator-2",
                    "name": "Gladiator.II.2024.1080p.WEBRip.x264-GROUP",
                    "progress": 0.50,
                    "dlspeed": 5000000,
                    "upspeed": 0,
                    "eta": 600,
                    "state": "downloading",
                    "size": 10000000000,
                    "completed": 5000000000,
                    "num_seeds": 20,
                    "num_leechs": 3,
                }
            ],
        )

        radarr.lookup.cache_clear()
        radarr.get_by_external_id.cache_clear()
        radarr.get_tags.cache_clear()
        radarr.get_queue.cache_clear()
        sonarr.lookup.cache_clear()
        sonarr.get_tags.cache_clear()
        sonarr.get_queue.cache_clear()
        qbittorrent.get_transfer_info.cache_clear()
        qbittorrent.get_torrents.cache_clear()

        # Nikos asks for Gladiator II: not his tag (tag 2 != tag 1).
        # Downloading info must NOT be revealed!
        ctx_nikos = ToolContext(user=viewer, session=db)
        res_nikos = await check_media(ctx_nikos, title="Gladiator II")
        assert res_nikos["found"] is True
        assert res_nikos["on_server"] is False
        assert "downloading" not in res_nikos

        # Thanos (admin and requester) asks for Gladiator II: download info is revealed with clean title
        radarr.lookup.cache_clear()
        radarr.get_by_external_id.cache_clear()
        radarr.get_tags.cache_clear()
        radarr.get_queue.cache_clear()
        sonarr.lookup.cache_clear()

        ctx_thanos = ToolContext(user=owner, session=db)
        res_thanos = await check_media(ctx_thanos, title="Gladiator II")
        assert res_thanos["found"] is True
        assert "downloading" in res_thanos
        assert res_thanos["downloading"]["name"] == "Gladiator II (2024)"
        assert "1080p" not in res_thanos["downloading"]["name"]


def test_recommendation_prompt_system_instruction(viewer):
    """The system instruction must encourage recommendations, interview options, and no thought leakage."""
    from app.agent.prompt import build_system_instruction

    prompt = build_system_instruction(viewer)

    # Must encourage recommendations from general knowledge
    assert "cinematic knowledge" in prompt.lower()
    assert "recommend" in prompt.lower()

    # Must include interview & clickable options convention
    assert "[Options:" in prompt

    # Must strictly forbid leaking chain of thought
    assert "chain of thought" in prompt.lower()
    assert "internal thinking" in prompt.lower()


@pytest.mark.asyncio
async def test_unmanaged_qbit_downloads_ignored_and_arr_downloading_only(as_viewer, owner, monkeypatch):
    """Server downloads must ONLY be items in Radarr/Sonarr defined as downloading.
    
    Unmanaged downloads in qBittorrent (e.g. personal torrents) and completed/imported
    items in Radarr/Sonarr must be ignored even for admins.
    """
    import respx
    from app.integrations.arr import radarr, sonarr
    from app.integrations.downloads import get_filtered_download_telemetry
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "key-radarr")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "key-sonarr")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbittorrent-test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "admin")
    qbittorrent._sid = "test-sid"

    # Radarr queue:
    # 1. Dune: actively downloading (status="downloading")
    # 2. Inception: completed/imported (status="completed", trackedDownloadState="importPending") -> MUST BE IGNORED
    radarr_queue = {
        "records": [
            {
                "downloadId": "hash-dune-movie",
                "title": "Dune.Part.Two.2024.1080p-GROUP",
                "status": "downloading",
                "trackedDownloadState": "downloading",
                "movie": {"id": 101, "title": "Dune: Part Two", "year": 2024, "tags": [1]},
            },
            {
                "downloadId": "hash-inception-movie",
                "title": "Inception.2010.1080p-GROUP",
                "status": "completed",
                "trackedDownloadState": "importPending",
                "movie": {"id": 102, "title": "Inception", "year": 2010, "tags": [1]},
            },
        ]
    }

    # qBittorrent torrents:
    # 1. Dune (in Radarr queue, downloading) -> INCLUDED
    # 2. Inception (in Radarr queue, but completed) -> IGNORED
    # 3. Ubuntu-ISO (personal torrent, NOT in Radarr or Sonarr) -> IGNORED
    qb_torrents = [
        {
            "hash": "hash-dune-movie",
            "name": "Dune.Part.Two.2024.1080p-GROUP",
            "progress": 0.40,
            "dlspeed": 5242880,  # 5 MB/s
            "upspeed": 0,
            "eta": 300,
            "state": "downloading",
            "size": 10000000000,
            "completed": 4000000000,
            "num_seeds": 20,
            "num_leechs": 2,
        },
        {
            "hash": "hash-inception-movie",
            "name": "Inception.2010.1080p-GROUP",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 1048576,
            "eta": 8640000,
            "state": "seeding",
            "size": 8000000000,
            "completed": 8000000000,
            "num_seeds": 50,
            "num_leechs": 0,
        },
        {
            "hash": "hash-ubuntu-iso",
            "name": "ubuntu-24.04-desktop-amd64.iso",
            "progress": 0.90,
            "dlspeed": 20971520,  # 20 MB/s (unrelated traffic)
            "upspeed": 5242880,
            "eta": 60,
            "state": "downloading",
            "size": 5000000000,
            "completed": 4500000000,
            "num_seeds": 100,
            "num_leechs": 10,
        },
    ]

    with respx.mock:
        respx.get("http://qbittorrent-test:8080/api/v2/transfer/info").respond(
            status_code=200,
            json={"connection_status": "connected", "dl_info_speed": 26214400, "up_info_speed": 6291456},
        )
        respx.get("http://qbittorrent-test:8080/api/v2/torrents/info").respond(
            status_code=200,
            json=qb_torrents,
        )
        respx.get("http://radarr-test:7878/api/v3/tag").respond(
            status_code=200,
            json=[{"id": 1, "label": "pulsarr-nikos"}],
        )
        respx.get("http://radarr-test:7878/api/v3/queue").respond(
            status_code=200,
            json=radarr_queue,
        )
        respx.get("http://sonarr-test:8989/api/v3/tag").respond(
            status_code=200,
            json=[],
        )
        respx.get("http://sonarr-test:8989/api/v3/queue").respond(
            status_code=200,
            json={"records": []},
        )

        radarr.get_tags.cache_clear()
        radarr.get_queue.cache_clear()
        sonarr.get_tags.cache_clear()
        sonarr.get_queue.cache_clear()
        qbittorrent.get_transfer_info.cache_clear()
        qbittorrent.get_torrents.cache_clear()

        # Admin check: Even the admin must ONLY see Dune, NEVER the Ubuntu ISO or completed Inception
        telemetry = await get_filtered_download_telemetry(owner)
        assert telemetry["available"] is True
        assert telemetry["active_count"] == 1
        assert len(telemetry["downloads"]) == 1
        dl = telemetry["downloads"][0]
        assert dl["name"] == "Dune: Part Two (2024)"

        # Speeds must reflect only the server download (5 MB/s), NOT the 25 MB/s global qbit speed
        assert dl["download_speed"] == 5242880
        assert telemetry["total_download_speed"] == 5242880
        assert telemetry["total_download_speed_human"] == "5.0 MB/s"

