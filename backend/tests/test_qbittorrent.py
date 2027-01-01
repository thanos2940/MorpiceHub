"""Tests for qBittorrent integration, download telemetry, and agent tool."""

from __future__ import annotations

import asyncio
import logging

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.agent.handlers import ToolContext, get_download_status
from app.config import settings
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    NotConfigured,
    ServiceMaintenanceError,
    close_http_client,
    format_service_unavailable_reason,
    get_http_client,
    scoped_request_deadline,
)
from app.integrations.qbittorrent import (
    ACTIVE_DOWNLOAD_STATES,
    AUTH_FAILURE_COOLDOWN,
    AUTH_FAILURE_THRESHOLD,
    NON_SEEDING_TORRENT_FILTERS,
    QB_REQUEST_DEADLINE_SECONDS,
    QB_TORRENT_HASH_CHUNK_CONCURRENCY,
    TORRENT_HASH_CHUNK_SIZE,
    QBittorrentClient,
    format_eta,
    format_size,
    format_speed,
    normalize_progress,
    normalize_state,
    qbittorrent,
)
from app.models import User

MOCK_QB_URL = "http://qbittorrent-test:8080"

TRANSFER_DATA = {
    "connection_status": "connected",
    "dht_nodes": 450,
    "dl_info_data": 53687091200,
    "dl_info_speed": 15728640,  # 15 MB/s
    "dl_rate_limit": 0,
    "up_info_data": 10737418240,
    "up_info_speed": 1048576,  # 1 MB/s
    "up_rate_limit": 0,
}

TORRENTS_DATA = [
    {
        "hash": "hash-dune-2",
        "name": "Dune.Part.Two.2024.2160p.UHD.Remux",
        "progress": 0.734,
        "dlspeed": 12582912,  # 12 MB/s
        "upspeed": 524288,
        "eta": 450,  # 7m 30s
        "state": "downloading",
        "size": 50000000000,
        "total_size": 50000000000,
        "completed": 36700000000,
        "downloaded": 36700000000,
        "num_seeds": 54,
        "num_leechs": 12,
    },
    {
        "hash": "hash-oppenheimer",
        "name": "Oppenheimer.2023.1080p.BluRay.x264",
        "progress": 1.0,
        "dlspeed": 0,
        "upspeed": 262144,
        "eta": 8640000,
        "state": "pausedUP",
        "size": 15000000000,
        "total_size": 15000000000,
        "completed": 15000000000,
        "downloaded": 15000000000,
        "num_seeds": 120,
        "num_leechs": 0,
    },
    {
        "hash": "hash-stalled",
        "name": "Rare.Documentary.1994.720p",
        "progress": 0.12,
        "dlspeed": 0,
        "upspeed": 0,
        "eta": 8640000,
        "state": "stalledDL",
        "size": 2000000000,
        "total_size": 2000000000,
        "completed": 240000000,
        "downloaded": 240000000,
        "num_seeds": 0,
        "num_leechs": 1,
    },
]


@pytest.fixture(autouse=True)
def reset_qb_client(monkeypatch):
    """Ensure clean client configuration and cache state for each test."""
    monkeypatch.setattr(settings, "qbittorrent_url", MOCK_QB_URL)
    monkeypatch.setattr(settings, "qbittorrent_username", "admin")
    monkeypatch.setattr(settings, "qbittorrent_password", "adminadmin")
    monkeypatch.setattr(qbittorrent, "base_url", MOCK_QB_URL)
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "adminadmin")
    monkeypatch.setattr(qbittorrent, "_sid", None)
    qbittorrent.reset_auth_backoff()
    qbittorrent.get_transfer_info.cache_clear()
    qbittorrent.get_torrents.cache_clear()
    yield
    qbittorrent.get_transfer_info.cache_clear()
    qbittorrent.get_torrents.cache_clear()
    qbittorrent._sid = None
    qbittorrent.reset_auth_backoff()


# --------------------------------------------------------------------------
# Unit tests for formatters and helpers
# --------------------------------------------------------------------------

def test_speed_formatter():
    assert format_speed(0) == "0 B/s"
    assert format_speed(500) == "500 B/s"
    assert format_speed(1024) == "1 KB/s"
    assert format_speed(15728640) == "15.0 MB/s"
    assert format_speed(1073741824) == "1.00 GB/s"


def test_size_formatter():
    assert format_size(0) == "0 B"
    assert format_size(500) == "500 B"
    assert format_size(2048) == "2 KB"
    assert format_size(104857600) == "100.0 MB"
    assert format_size(53687091200) == "50.00 GB"


def test_eta_formatter():
    assert format_eta(None) == "unknown"
    assert format_eta(0) == "unknown"
    assert format_eta(-5) == "unknown"
    assert format_eta(8640000) == "unknown"
    assert format_eta(45) == "45s"
    assert format_eta(125) == "2m 5s"
    assert format_eta(3600) == "1h"
    assert format_eta(3720) == "1h 2m"
    assert format_eta(90000) == "1d 1h"


def test_normalize_state():
    assert normalize_state("downloading") == "downloading"
    assert normalize_state("forcedDL") == "downloading"
    assert normalize_state("stalledDL") == "stalled"
    assert normalize_state("pausedDL") == "paused"
    assert normalize_state("stoppedDL") == "paused"
    assert normalize_state("pausedUP") == "completed"
    assert normalize_state("stoppedUP") == "completed"
    assert normalize_state("uploading") == "seeding"
    assert normalize_state("stalledUP") == "seeding"
    assert normalize_state("queuedDL") == "queued"
    assert normalize_state("checkingDL") == "checking"
    assert normalize_state("checkingUP") == "checking"
    assert normalize_state("checkingResumeData") == "checking"
    assert normalize_state("moving") == "moving"
    assert normalize_state("allocating") == "allocating"
    assert normalize_state("error") == "error"
    assert {"moving", "checkingUP", "checkingResumeData"}.issubset(ACTIVE_DOWNLOAD_STATES)
    assert NON_SEEDING_TORRENT_FILTERS == ("downloading", "paused", "errored", "moving", "checking")


def test_parse_torrent_optional_timestamps():
    parsed = qbittorrent._parse_torrent(
        {
            "hash": "abc",
            "name": "Movie.2024",
            "progress": 0.5,
            "state": "downloading",
            "added_on": 1700000100,
            "last_activity": "1700000200",
            "completion_on": -1,
        }
    )
    assert parsed["added_on"] == 1700000100
    assert parsed["last_activity"] == 1700000200
    assert parsed["completion_on"] is None

    invalid = qbittorrent._parse_torrent(
        {
            "hash": "def",
            "name": "Movie.2025",
            "progress": 1.0,
            "state": "stoppedUP",
            "added_on": 0,
            "last_activity": "not-a-timestamp",
            "completion_on": True,
        }
    )
    assert invalid["added_on"] is None
    assert invalid["last_activity"] is None
    assert invalid["completion_on"] is None
    assert invalid["state"] == "completed"


def test_normalize_progress():
    assert normalize_progress(0) == 0.0
    assert normalize_progress(0.7342) == 73.4
    assert normalize_progress(1.0) == 100.0
    assert normalize_progress(85.5) == 85.5


# --------------------------------------------------------------------------
# QBittorrentClient tests
# --------------------------------------------------------------------------

@pytest.mark.asyncio
@respx.mock
async def test_login_success_and_cookie_reuse():
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=test-session-sid-123; HttpOnly; path=/"},
    )
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )

    info = await qbittorrent.get_transfer_info()
    assert info["connection_status"] == "connected"
    assert qbittorrent._sid == "test-session-sid-123"
    assert login_route.call_count == 1
    assert transfer_route.call_count == 1

    # Second call should reuse SID without re-logging in
    qbittorrent.get_transfer_info.cache_clear()
    await qbittorrent.get_transfer_info()
    assert login_route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_login_failure_raises():
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=403,
        text="Fails.",
    )

    with pytest.raises(IntegrationError) as exc_info:
        await qbittorrent._login()

    assert "Authentication failed" in str(exc_info.value)
    assert qbittorrent._sid is None


@pytest.mark.asyncio
@respx.mock
async def test_session_expiry_triggers_relogin():
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=initial-sid; HttpOnly; path=/"},
    )
    # First attempt returns 403 (expired session)
    route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info")
    route.side_effect = [
        httpx.Response(status_code=403, text="Forbidden"),
        httpx.Response(status_code=200, json=TRANSFER_DATA),
    ]

    qbittorrent._sid = "old-expired-sid"
    info = await qbittorrent.get_transfer_info()
    assert info["connection_status"] == "connected"
    assert route.call_count == 2


@pytest.mark.asyncio
async def test_unconfigured_client_raises(monkeypatch):
    monkeypatch.setattr(settings, "qbittorrent_url", None)
    client = QBittorrentClient()
    assert client.configured is False

    with pytest.raises(NotConfigured):
        await client.get_transfer_info()


@pytest.mark.asyncio
@respx.mock
async def test_get_download_telemetry_aggregation():
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    telemetry = await qbittorrent.get_download_telemetry()
    assert telemetry["available"] is True
    assert telemetry["total_download_speed_human"] == "15.0 MB/s"
    assert telemetry["total_upload_speed_human"] == "1.0 MB/s"
    # Active downloads should include downloading and stalledDL, excluding pausedUP (completed)
    assert telemetry["active_count"] == 2
    downloads = telemetry["downloads"]
    assert len(downloads) == 2
    assert downloads[0]["name"] == "Dune.Part.Two.2024.2160p.UHD.Remux"
    assert downloads[0]["progress"] == 73.4
    assert downloads[0]["download_speed_human"] == "12.0 MB/s"
    assert downloads[0]["eta_human"] == "7m 30s"
    assert downloads[0]["state"] == "downloading"


@pytest.mark.asyncio
@respx.mock
async def test_find_download():
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    found = await qbittorrent.find_download("Dune Part Two")
    assert found is not None
    assert "Dune.Part.Two" in found["name"]
    assert found["progress"] == 73.4

    not_found = await qbittorrent.find_download("Nonexistent Movie")
    assert not_found is None


# --------------------------------------------------------------------------
# Agent Tool: get_download_status tests
# --------------------------------------------------------------------------

@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_all_downloads(db: Session, viewer: User):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert result["count"] == 2
    assert result["total_download_speed"] == "15.0 MB/s"
    assert len(result["active_downloads"]) == 2
    assert result["active_downloads"][0]["name"] == "Dune.Part.Two.2024.2160p.UHD.Remux"
    assert result["active_downloads"][0]["progress_percent"] == 73.4


@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_specific_query(db: Session, viewer: User):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx, query="Dune")

    assert result["found"] is True
    assert result["title"] == "Dune.Part.Two.2024.2160p.UHD.Remux"
    assert result["progress_percent"] == 73.4
    assert result["download_speed"] == "12.0 MB/s"
    assert result["eta"] == "7m 30s"


@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_empty_downloads(db: Session, viewer: User):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json={"connection_status": "connected", "dl_info_speed": 0, "up_info_speed": 0},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=[],
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert result["count"] == 0
    assert result["active_downloads"] == []
    assert "no active downloads" in result["note"].lower()


@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_not_found(db: Session, viewer: User):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx, query="Barbie")

    assert result["found"] is False
    assert "No download matching" in result["note"]


@pytest.mark.asyncio
@respx.mock
async def test_check_media_qbittorrent_enrichment(db: Session, viewer: User, monkeypatch):
    from app.agent.handlers import check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)

    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await check_media(ctx, title="Dune: Part Two")

    assert result["found"] is True
    assert "Dune.Part.Two" in result["title"]
    assert result["downloading"]["progress_percent"] == 73.4
    assert result["downloading"]["download_speed"] == "12.0 MB/s"
    assert result["downloading"]["eta"] == "7m 30s"


@pytest.mark.asyncio
@respx.mock
async def test_bypass_auth_mode(monkeypatch):
    monkeypatch.setattr(settings, "qbittorrent_username", None)
    qb = QBittorrentClient()
    qb.username = None

    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(status_code=200)
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )

    info = await qb.get_transfer_info()
    assert info["connection_status"] == "connected"
    assert login_route.call_count == 0
    assert transfer_route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_unreachable(db: Session, viewer: User):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").mock(
        side_effect=httpx.ConnectError("Connection refused")
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert "error" in result
    assert "not responding" in result["error"]


# --------------------------------------------------------------------------
# API endpoints tests
# --------------------------------------------------------------------------

@respx.mock
def test_status_downloads_endpoint(as_viewer: TestClient):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    resp = as_viewer.get("/api/status/downloads")
    assert resp.status_code == 200
    data = resp.json()
    assert data["available"] is True
    assert data["active_count"] == 2
    assert data["total_download_speed"] == 15728640
    assert len(data["downloads"]) == 2
    assert data["downloads"][0]["name"] == "Dune.Part.Two.2024.2160p.UHD.Remux"


@respx.mock
def test_status_downloads_fallback_when_down(as_viewer: TestClient):
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").mock(
        side_effect=httpx.ConnectError("Connection refused")
    )

    resp = as_viewer.get("/api/status/downloads")
    assert resp.status_code == 200
    data = resp.json()
    assert data["available"] is False
    assert data["downloads"] == []
    assert data["reason"] == "The download services are not responding"


@respx.mock
def test_integrations_health_includes_qbittorrent(as_owner: TestClient):
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    # mock other pings
    respx.get("http://tautulli:8181/api/v2").respond(status_code=200, json={"response": {"result": "success"}})
    respx.get("http://radarr:7878/api/v3/system/status").respond(status_code=200, json={})
    respx.get("http://sonarr:8989/api/v3/system/status").respond(status_code=200, json={})
    respx.get("http://pulsarr:3003/api/v1/system/status").respond(status_code=200, json={})
    respx.get("http://plex:32400/").respond(status_code=200, json={"MediaContainer": {}})

    resp = as_owner.get("/api/status/integrations")
    assert resp.status_code == 200
    data = resp.json()
    assert "qbittorrent" in data
    assert data["qbittorrent"]["configured"] is True


@pytest.mark.asyncio
@respx.mock
async def test_paused_download_included_in_telemetry():
    """Paused downloads (pausedDL) must be included in active downloads, while completed seeding (pausedUP) are not."""
    mixed_torrents = [
        {
            "hash": "hash-paused-dl",
            "name": "Gladiator.II.2024.1080p",
            "progress": 0.45,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": "pausedDL",
            "size": 10000000000,
            "completed": 4500000000,
            "num_seeds": 0,
            "num_leechs": 0,
        },
        {
            "hash": "hash-finished-up",
            "name": "The.Matrix.1999.1080p",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": "pausedUP",
            "size": 8000000000,
            "completed": 8000000000,
            "num_seeds": 0,
            "num_leechs": 0,
        },
    ]

    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=mixed_torrents,
    )

    telemetry = await qbittorrent.get_download_telemetry()
    assert telemetry["available"] is True
    assert telemetry["active_count"] == 1
    dl = telemetry["downloads"][0]
    assert dl["name"] == "Gladiator.II.2024.1080p"
    assert dl["state"] == "paused"
    assert dl["progress"] == 45.0


@pytest.mark.asyncio
@respx.mock
async def test_find_download_fuzzy_articles_and_digits():
    """Fuzzy matching must handle articles (The/το), digit-word equivalents (2 <-> Two), and subtitles."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    # 1. "The Dune" -> stripped "The", matches "Dune.Part.Two"
    m1 = await qbittorrent.find_download("The Dune")
    assert m1 is not None
    assert "Dune" in m1["name"]

    # 2. "Dune 2" -> "2" maps to "Two", matches "Dune.Part.Two"
    m2 = await qbittorrent.find_download("Dune 2")
    assert m2 is not None
    assert "Dune.Part.Two" in m2["name"]

    # 3. Greek article "το Dune" -> stripped "το", matches "Dune.Part.Two"
    m3 = await qbittorrent.find_download("το Dune")
    assert m3 is not None
    assert "Dune" in m3["name"]

    # 4. Partial substring match
    m4 = await qbittorrent.find_download("Remux")
    assert m4 is not None
    assert "Dune" in m4["name"]


@pytest.mark.asyncio
@pytest.mark.parametrize("raw_state", ["moving", "checkingUP", "checkingResumeData"])
@respx.mock
async def test_find_download_ranks_moving_and_checking_in_active_tier(raw_state: str):
    """find_download must rank moving, checkingUP, and checkingResumeData above paused and completed items."""
    torrents = [
        {
            "hash": "seed-1",
            "name": "Interstellar.2014.1080p.BluRay",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 500000,
            "eta": 8640000,
            "state": "uploading",
            "size": 10000000000,
            "downloaded": 10000000000,
        },
        {
            "hash": "paused-1",
            "name": "Interstellar.2014.1080p.BluRay",
            "progress": 0.5,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": "pausedDL",
            "size": 10000000000,
            "downloaded": 5000000000,
        },
        {
            "hash": f"active-{raw_state}",
            "name": "Interstellar.2014.1080p.BluRay",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": raw_state,
            "size": 10000000000,
            "downloaded": 10000000000,
        },
    ]
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=torrents,
    )

    match = await qbittorrent.find_download("Interstellar")
    assert match is not None
    assert match["hash"] == f"active-{raw_state}"
    assert match["raw_state"] == raw_state


@pytest.mark.asyncio
@respx.mock
async def test_agent_tool_generic_queries(db: Session, viewer: User):
    """Generic queries like 'downloads', 'all', 'λήψεις' should list all active downloads rather than searching."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    ctx = ToolContext(user=viewer, session=db)

    # 'downloads' query
    res1 = await get_download_status(ctx, query="downloads")
    assert "active_downloads" in res1
    assert res1["count"] == 2

    # Greek 'λήψεις' query
    res2 = await get_download_status(ctx, query="λήψεις")
    assert "active_downloads" in res2
    assert res2["count"] == 2


def test_formatters_edge_cases():
    """Formatters must safely handle negative values, NaN, strings, and nulls."""

    # format_speed
    assert format_speed(None) == "0 B/s"
    assert format_speed(-100) == "0 B/s"
    assert format_speed(float("nan")) == "0 B/s"
    assert format_speed("invalid") == "0 B/s"

    # format_size
    assert format_size(None) == "0 B"
    assert format_size(-50) == "0 B"
    assert format_size(float("nan")) == "0 B"
    assert format_size("bad") == "0 B"

    # format_eta
    assert format_eta(None) == "unknown"
    assert format_eta(-1) == "unknown"
    assert format_eta(float("nan")) == "unknown"
    assert format_eta(8640000) == "unknown"
    assert format_eta(10000000) == "unknown"
    assert format_eta("invalid") == "unknown"
    assert format_eta("120") == "2m"

    # normalize_progress
    assert normalize_progress(None) == 0.0
    assert normalize_progress(float("nan")) == 0.0
    assert normalize_progress("invalid") == 0.0
    assert normalize_progress(-10) == 0.0
    assert normalize_progress(150) == 100.0


@pytest.mark.asyncio
@respx.mock
async def test_check_media_paused_or_completed_note(db: Session, viewer: User, monkeypatch):
    """check_media should reflect paused and completed torrent states in the note."""
    from app.agent.handlers import check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)

    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=[
            {
                "hash": "hash-gladiator",
                "name": "Gladiator.II.2024.1080p",
                "progress": 0.45,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "pausedDL",
                "size": 10000000000,
                "completed": 4500000000,
                "num_seeds": 0,
                "num_leechs": 0,
            }
        ],
    )

    ctx = ToolContext(user=viewer, session=db)
    result = await check_media(ctx, title="Gladiator 2")

    assert result["found"] is True
    assert result["downloading"]["status"] == "paused"
    assert "paused in qbittorrent" in result["note"].lower()
    assert result["downloading"]["download_speed"] == "0 B/s"


@pytest.mark.asyncio
@respx.mock
async def test_delete_torrent_empty_hash_returns_false_without_request():
    delete_route = respx.post(f"{MOCK_QB_URL}/api/v2/torrents/delete").respond(status_code=200)

    assert await qbittorrent.delete_torrent("") is False
    assert await qbittorrent.delete_torrent("   ") is False
    assert delete_route.call_count == 0


@pytest.mark.asyncio
@respx.mock
async def test_delete_torrent_http_error_raises_integration_error():
    qbittorrent._sid = "valid-sid"
    delete_route = respx.post(f"{MOCK_QB_URL}/api/v2/torrents/delete").respond(
        status_code=500,
        text="Internal Server Error",
    )

    with pytest.raises(IntegrationError) as exc_info:
        await qbittorrent.delete_torrent("hash-dune-2", delete_files=True)
    assert exc_info.value.status_code == 500
    assert delete_route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_delete_torrent_403_relogin_retry_and_cache_invalidation():
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=refreshed-sid; HttpOnly; path=/"},
    )
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    torrents_route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )
    delete_route = respx.post(f"{MOCK_QB_URL}/api/v2/torrents/delete")
    delete_route.side_effect = [
        httpx.Response(status_code=403, text="Forbidden"),
        httpx.Response(status_code=200, text=""),
    ]

    qbittorrent._sid = "expired-sid"
    # Populate both TTL caches before deletion
    await qbittorrent.get_transfer_info()
    await qbittorrent.get_torrents()
    assert transfer_route.call_count == 1
    assert torrents_route.call_count == 1

    ok = await qbittorrent.delete_torrent("  hash-dune-2  ", delete_files=True)
    assert ok is True
    assert login_route.call_count == 1
    assert delete_route.call_count == 2
    assert qbittorrent._sid == "refreshed-sid"
    retry_req = delete_route.calls[-1].request
    assert retry_req.headers.get("cookie") == "SID=refreshed-sid"
    assert b"hashes=hash-dune-2" in retry_req.content
    assert b"deleteFiles=true" in retry_req.content

    # Caches must have been cleared so subsequent reads hit the network
    await qbittorrent.get_transfer_info()
    await qbittorrent.get_torrents()
    assert transfer_route.call_count == 2
    assert torrents_route.call_count == 2


@pytest.mark.asyncio
@respx.mock
async def test_concurrent_session_expiry_deduplicates_relogin():
    qbittorrent._sid = "expired-sid"
    expired_seen = 0
    both_expired = asyncio.Event()

    async def handle_transfer(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-sid":
            expired_seen += 1
            if expired_seen == 2:
                both_expired.set()
            else:
                await both_expired.wait()
            return httpx.Response(status_code=401, text="Unauthorized")
        assert request.headers.get("cookie") == "SID=refreshed-sid"
        return httpx.Response(status_code=200, json=TRANSFER_DATA)

    async def handle_torrents(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-sid":
            expired_seen += 1
            if expired_seen == 2:
                both_expired.set()
            else:
                await both_expired.wait()
            return httpx.Response(status_code=403, text="Forbidden")
        assert request.headers.get("cookie") == "SID=refreshed-sid"
        return httpx.Response(status_code=200, json=TORRENTS_DATA)

    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=refreshed-sid; HttpOnly; path=/"},
    )
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(side_effect=handle_transfer)
    torrents_route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=handle_torrents)

    transfer, torrents = await asyncio.gather(
        qbittorrent.get_transfer_info(),
        qbittorrent.get_torrents(),
    )

    assert transfer["connection_status"] == "connected"
    assert len(torrents) == len(TORRENTS_DATA)
    assert login_route.call_count == 1
    assert transfer_route.call_count == 2
    assert torrents_route.call_count == 2
    assert qbittorrent._sid == "refreshed-sid"


@pytest.mark.asyncio
@respx.mock
async def test_concurrent_session_expiry_coalesces_failed_relogin_and_recovers_later():
    qbittorrent._sid = "expired-sid"
    expired_seen = 0
    both_expired = asyncio.Event()

    async def handle_transfer(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-sid":
            expired_seen += 1
            if expired_seen == 2:
                both_expired.set()
            else:
                await both_expired.wait()
            return httpx.Response(status_code=403, text="Forbidden")
        assert request.headers.get("cookie") == "SID=recovered-sid"
        return httpx.Response(status_code=200, json=TRANSFER_DATA)

    async def handle_torrents(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-sid":
            expired_seen += 1
            if expired_seen == 2:
                both_expired.set()
            else:
                await both_expired.wait()
            return httpx.Response(status_code=403, text="Forbidden")
        assert request.headers.get("cookie") == "SID=recovered-sid"
        return httpx.Response(status_code=200, json=TORRENTS_DATA)

    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login")
    login_route.side_effect = [
        httpx.Response(status_code=500, text="Temporary failure"),
        httpx.Response(
            status_code=200,
            text="Ok.",
            headers={"set-cookie": "SID=recovered-sid; HttpOnly; path=/"},
        ),
    ]
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(side_effect=handle_transfer)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=handle_torrents)

    results = await asyncio.gather(
        qbittorrent.get_transfer_info(),
        qbittorrent.get_torrents(),
        return_exceptions=True,
    )

    errors = [r for r in results if isinstance(r, IntegrationError)]
    assert len(errors) == 2
    assert login_route.call_count == 1
    assert qbittorrent._sid is None

    # A subsequent request after the failed batch recovers cleanly via a fresh login.
    info = await qbittorrent.get_transfer_info()
    assert info["connection_status"] == "connected"
    assert login_route.call_count == 2
    assert qbittorrent._sid == "recovered-sid"


@pytest.mark.asyncio
@respx.mock
async def test_stopped_v5_states_in_telemetry():
    """qBittorrent v5 stoppedDL must appear as paused while stoppedUP is excluded."""
    v5_torrents = [
        {
            "hash": "hash-stopped-dl",
            "name": "Gladiator.II.2024.1080p",
            "progress": 0.35,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": "stoppedDL",
            "size": 10000000000,
            "completed": 3500000000,
            "num_seeds": 0,
            "num_leechs": 0,
        },
        {
            "hash": "hash-stopped-up",
            "name": "The.Matrix.1999.1080p",
            "progress": 1.0,
            "dlspeed": 0,
            "upspeed": 0,
            "eta": 8640000,
            "state": "stoppedUP",
            "size": 8000000000,
            "completed": 8000000000,
            "num_seeds": 0,
            "num_leechs": 0,
        },
    ]

    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=v5_torrents,
    )

    telemetry = await qbittorrent.get_download_telemetry()
    assert telemetry["available"] is True
    assert telemetry["active_count"] == 1
    assert telemetry["downloads"][0]["name"] == "Gladiator.II.2024.1080p"
    assert telemetry["downloads"][0]["state"] == "paused"


@pytest.mark.asyncio
@respx.mock
async def test_get_all_torrents_summary_memoizes_parsed_output_and_invalidates_on_cache_clear(
    monkeypatch,
):
    """Consecutive calls within TTL_LIVE parse once; get_torrents.cache_clear() forces a fresh parse."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    torrents_route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=TORRENTS_DATA,
    )

    parse_calls = 0
    orig_parse = qbittorrent._parse_torrent

    def spy_parse(torrent: dict):
        nonlocal parse_calls
        parse_calls += 1
        return orig_parse(torrent)

    monkeypatch.setattr(qbittorrent, "_parse_torrent", spy_parse)

    first = await qbittorrent.get_all_torrents_summary()
    second = await qbittorrent.get_all_torrents_summary()

    assert first is second
    assert len(first) == len(TORRENTS_DATA)
    assert torrents_route.call_count == 1
    # Regression guard: must only parse once on cached get_torrents hits.
    assert parse_calls == len(TORRENTS_DATA)

    # Clearing get_torrents cache directly must invalidate the memoized summary automatically.
    qbittorrent.get_torrents.cache_clear()
    third = await qbittorrent.get_all_torrents_summary()

    assert third is not first
    assert third == first
    assert torrents_route.call_count == 2
    assert parse_calls == 2 * len(TORRENTS_DATA)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        IntegrationError("qbittorrent", "circuit breaker open (retry in 30s)"),
        ServiceMaintenanceError("qbittorrent"),
    ],
)
async def test_qbittorrent_login_preserves_integration_error(monkeypatch, exc: IntegrationError):
    """_login must re-raise IntegrationError without re-wrapping or stripping status_code."""
    client = QBittorrentClient(
        base_url=MOCK_QB_URL,
        username="admin",
        password="secret",
    )

    async def fake_send(method: str, url: str, **kwargs):
        raise exc

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as exc_info:
        await client._login()

    assert exc_info.value is exc
    assert exc_info.value.status_code == exc.status_code
    assert "login request failed" not in str(exc_info.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        IntegrationError("qbittorrent", "circuit breaker open (retry in 30s)"),
        ServiceMaintenanceError("qbittorrent"),
    ],
)
async def test_qbittorrent_request_qb_retry_preserves_integration_error(
    monkeypatch,
    exc: IntegrationError,
):
    """request_qb re-login retry must re-raise IntegrationError without re-wrapping."""
    client = QBittorrentClient(
        base_url=MOCK_QB_URL,
        username="admin",
        password="secret",
    )
    client._sid = "stale-sid"

    send_calls = 0

    async def fake_send(method: str, url: str, **kwargs):
        nonlocal send_calls
        send_calls += 1
        if send_calls == 1:
            return httpx.Response(403, text="Forbidden")
        raise exc

    async def fake_login() -> bool:
        client._sid = "fresh-sid"
        return True

    monkeypatch.setattr(client, "_send", fake_send)
    monkeypatch.setattr(client, "_login", fake_login)

    with pytest.raises(IntegrationError) as exc_info:
        await client.request_qb("GET", "/api/v2/transfer/info")

    assert send_calls == 2
    assert exc_info.value is exc
    assert exc_info.value.status_code == exc.status_code
    assert "retry failed" not in str(exc_info.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error_factory", "expected_suffix"),
    [
        (lambda svc: ServiceMaintenanceError(svc), "is in maintenance mode"),
        (lambda svc: IntegrationError(svc, "HTTP 401: Unauthorized", status_code=401), "authentication failed"),
        (lambda svc: IntegrationError(svc, "HTTP 403: Forbidden", status_code=403), "authentication failed"),
        (lambda svc: IntegrationError(svc, "unreachable: connection refused"), "is not responding"),
    ],
)
async def test_download_telemetry_classifies_service_unavailable_reasons(
    monkeypatch,
    error_factory,
    expected_suffix: str,
):
    """get_filtered_download_telemetry classifies maintenance, auth, and unreachable errors."""
    from unittest.mock import AsyncMock

    from app.integrations import downloads as dl_mod
    from app.integrations.arr import radarr, sonarr
    from app.models import Role

    viewer = User(
        plex_uuid="uuid-viewer-classify",
        plex_user_id="viewer-classify",
        username="nikos",
        role=Role.USER,
        tautulli_user_id="1",
    )

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr-test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    mock_transfer = AsyncMock(side_effect=error_factory("qbittorrent"))
    mock_transfer.cache_clear = lambda: None
    monkeypatch.setattr(qbittorrent, "get_transfer_info", mock_transfer)
    mock_radarr_queue = AsyncMock(side_effect=error_factory("radarr"))
    mock_radarr_queue.cache_clear = lambda: None
    monkeypatch.setattr(radarr, "get_queue", mock_radarr_queue)
    monkeypatch.setattr(
        radarr,
        "get_user_tag_ids",
        AsyncMock(return_value={1}),
    )
    mock_sonarr_queue = AsyncMock(side_effect=error_factory("sonarr"))
    mock_sonarr_queue.cache_clear = lambda: None
    monkeypatch.setattr(sonarr, "get_queue", mock_sonarr_queue)
    monkeypatch.setattr(
        sonarr,
        "get_user_tag_ids",
        AsyncMock(return_value={1}),
    )

    telemetry = await dl_mod.get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is False
    assert telemetry["reason"] == (
        f"qBittorrent {expected_suffix}; "
        f"Radarr {expected_suffix}; "
        f"Sonarr {expected_suffix}"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("exc", "expected_reason"),
    [
        (ServiceMaintenanceError("qbittorrent"), "qBittorrent is in maintenance mode"),
        (IntegrationError("qbittorrent", "HTTP 401: Unauthorized", status_code=401), "qBittorrent authentication failed"),
        (IntegrationError("qbittorrent", "HTTP 403: Forbidden", status_code=403), "qBittorrent authentication failed"),
        (IntegrationError("qbittorrent", "unreachable: connection refused"), "qBittorrent is not responding"),
    ],
)
async def test_download_telemetry_classifies_qbittorrent_torrents_summary_error(
    monkeypatch,
    exc: IntegrationError,
    expected_reason: str,
):
    """Failure in get_all_torrents_summary also classifies the qBittorrent reason."""
    from unittest.mock import AsyncMock

    from app.integrations import downloads as dl_mod
    from app.integrations.arr import radarr, sonarr
    from app.models import Role

    viewer = User(
        plex_uuid="uuid-viewer-summary",
        plex_user_id="viewer-summary",
        username="nikos",
        role=Role.USER,
        tautulli_user_id="1",
    )

    monkeypatch.setattr(radarr, "base_url", "http://radarr-test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)

    mock_transfer = AsyncMock(return_value={"connection_status": "connected"})
    mock_transfer.cache_clear = lambda: None
    monkeypatch.setattr(qbittorrent, "get_transfer_info", mock_transfer)
    monkeypatch.setattr(
        qbittorrent,
        "get_all_torrents_summary",
        AsyncMock(side_effect=exc),
    )
    mock_radarr_queue = AsyncMock(
        return_value=[
            {
                "id": 1,
                "title": "Dune.2021.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "movie": {"id": 10, "title": "Dune", "year": 2021, "tags": [7]},
            }
        ]
    )
    mock_radarr_queue.cache_clear = lambda: None
    monkeypatch.setattr(radarr, "get_queue", mock_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value={7}))

    telemetry = await dl_mod.get_filtered_download_telemetry(viewer)

    assert telemetry["available"] is True
    assert telemetry["reason"] == expected_reason



@pytest.mark.asyncio
async def test_agent_tool_arr_only_returns_authorized_queue_with_stuck_verdicts(
    db: Session, viewer: User, monkeypatch
):
    from app.integrations.arr import radarr, sonarr
    from app.integrations.download_health import _tracker

    _tracker.reset()
    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    async def fake_radarr_queue():
        return [
            {
                "id": 1,
                "movieId": 101,
                "title": "Dune.Part.Two.2024.1080p.WEB-DL",
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [
                    {"messages": ["Not enough free space in /mnt/media/movies"]}
                ],
                "size": 10_000_000_000,
                "sizeleft": 0,
                "movie": {"id": 101, "title": "Dune: Part Two", "year": 2024, "tags": [10]},
            },
            {
                "id": 2,
                "movieId": 102,
                "title": "Other.User.Movie.2024.1080p",
                "status": "downloading",
                "size": 5_000_000_000,
                "sizeleft": 2_500_000_000,
                "movie": {"id": 102, "title": "Other User Movie", "year": 2024, "tags": [99]},
            },
        ]

    async def fake_sonarr_queue():
        return [
            {
                "id": 3,
                "seriesId": 201,
                "title": "Severance.S02E01.1080p.WEB-DL",
                "status": "downloading",
                "size": 4_000_000_000,
                "sizeleft": 1_000_000_000,
                "series": {"id": 201, "title": "Severance", "year": 2022, "tags": [20]},
                "episode": {"seasonNumber": 2, "episodeNumber": 1},
            }
        ]

    async def fake_radarr_tags(username):
        return {10}

    async def fake_sonarr_tags(username):
        return {20}

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert "error" not in result
    assert result["count"] == 2
    assert result["stuck_count"] == 1
    assert result["total_download_speed"] is None

    names = [d["name"] for d in result["active_downloads"]]
    assert any("Dune: Part Two" in n for n in names)
    assert any("Severance" in n for n in names)
    assert not any("Other User Movie" in n for n in names)

    stuck_item = next(d for d in result["active_downloads"] if d.get("stuck"))
    assert stuck_item["stuck_reason"] == "no_space"
    assert stuck_item["stuck_explanation"]
    assert "/mnt/media/movies" not in stuck_item["stuck_explanation"]
    assert stuck_item["needs_owner"] is True
    assert stuck_item["download_speed"] is None
    assert stuck_item["eta"] is None

    widget = result["_widgets"][0]
    assert widget["total_download_speed"] is None
    assert all(item["speed"] is None for item in widget["items"])
    assert any(item["stuck"] and item["needs_owner"] for item in widget["items"])

    options = result.get("_options") or []
    assert any("notify" in (opt.get("prompt") or "").lower() for opt in options)

    # Specific query in Arr-only mode also returns cleaned speed/ETA and stuck verdict
    queried = await get_download_status(ctx, query="Dune")
    assert queried["found"] is True
    assert queried["stuck"] is True
    assert queried["stuck_reason"] == "no_space"
    assert queried["needs_owner"] is True
    assert queried["download_speed"] is None
    assert queried["eta"] is None
    assert queried["total_download_speed"] is None
    assert any("notify" in (opt.get("prompt") or "").lower() for opt in queried.get("_options", []))


@pytest.mark.asyncio
async def test_agent_tool_unconfigured_returns_service_neutral_error(
    db: Session, viewer: User, monkeypatch
):
    from app.integrations.arr import radarr, sonarr

    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)

    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert "error" in result
    assert "not configured" in result["error"].lower()
    assert "qbittorrent" not in result["error"].lower()


@pytest.mark.asyncio
async def test_agent_tool_all_arr_services_down_returns_error_with_escalation(
    db: Session, viewer: User, monkeypatch
):
    from app.integrations.arr import radarr, sonarr

    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    async def fake_radarr_queue():
        raise IntegrationError("radarr", "Radarr down at /var/lib/radarr")

    async def fake_radarr_tags(username):
        return {10}

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    result = await get_download_status(ctx)

    assert "error" in result
    assert "active_downloads" not in result
    assert "not responding" in result["error"].lower()
    assert "qbittorrent" not in result["error"].lower()
    assert "/var/lib/radarr" not in result["error"]
    assert result.get("_options")
    assert any("notify" in (opt.get("label") or "").lower() or "owner" in (opt.get("prompt") or "").lower() or "notify" in (opt.get("prompt") or "").lower() for opt in result["_options"])



@pytest.mark.asyncio
@respx.mock
async def test_get_torrents_hashes_normalizes_dedupes_sorts_and_shares_cache():
    """Equivalent hash sets share one canonical TTL_LIVE cache entry and join with '|'."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=[TORRENTS_DATA[0], TORRENTS_DATA[1]],
    )

    first = await qbittorrent.get_torrents(hashes=["  HASH2  ", "hash1", "HASH1", ""])
    second = await qbittorrent.get_torrents(hashes=("hash1", "hash2"))

    assert first == second
    assert route.call_count == 1
    assert route.calls[0].request.url.params["hashes"] == "hash1|hash2"

    # Empty hash collection must short-circuit without calling qBittorrent.
    empty = await qbittorrent.get_torrents(hashes=[])
    assert empty == []
    assert route.call_count == 1

    # cache_clear() must invalidate hash-scoped entries too.
    qbittorrent.get_torrents.cache_clear()
    await qbittorrent.get_torrents(hashes=["hash1", "hash2"])
    assert route.call_count == 2


@pytest.mark.asyncio
@respx.mock
async def test_get_torrents_chunks_large_hash_requests():
    """Requests with more than TORRENT_HASH_CHUNK_SIZE hashes are chunked and merged."""
    from app.integrations.qbittorrent import TORRENT_HASH_CHUNK_SIZE

    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )

    seen_chunks: list[list[str]] = []

    def _responder(request):
        hashes_param = request.url.params.get("hashes", "")
        chunk = [h for h in hashes_param.split("|") if h]
        seen_chunks.append(chunk)
        payload = [
            {
                "hash": h,
                "name": f"Torrent.{h}",
                "progress": 0.5,
                "dlspeed": 1024,
                "upspeed": 0,
                "eta": 60,
                "state": "downloading",
                "size": 1000,
                "downloaded": 500,
            }
            for h in chunk
        ]
        return httpx.Response(200, json=payload)

    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)

    total = TORRENT_HASH_CHUNK_SIZE * 2 + 7
    requested = [f"h{i:04d}" for i in range(total)]
    result = await qbittorrent.get_torrents(hashes=requested)

    assert len(seen_chunks) == 3
    assert [len(c) for c in seen_chunks] == [TORRENT_HASH_CHUNK_SIZE, TORRENT_HASH_CHUNK_SIZE, 7]
    assert len(result) == total
    assert {t["hash"] for t in result} == set(requested)


@pytest.mark.asyncio
@respx.mock
async def test_get_torrents_summary_parses_scoped_only_and_invalidates_on_cache_clear(monkeypatch):
    """get_torrents_summary parses only returned scoped torrents and memoizes until cache_clear()."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").respond(
        status_code=200,
        json=[TORRENTS_DATA[0]],
    )

    parse_calls = 0
    orig_parse = qbittorrent._parse_torrent

    def spy_parse(torrent: dict):
        nonlocal parse_calls
        parse_calls += 1
        return orig_parse(torrent)

    monkeypatch.setattr(qbittorrent, "_parse_torrent", spy_parse)

    first = await qbittorrent.get_torrents_summary(hashes=["HASH1"])
    second = await qbittorrent.get_torrents_summary(hashes=["hash1"])

    assert first is second
    assert len(first) == 1
    assert route.call_count == 1
    assert route.calls[0].request.url.params["hashes"] == "hash1"
    assert parse_calls == 1

    qbittorrent.get_torrents.cache_clear()
    third = await qbittorrent.get_torrents_summary(hashes=["hash1"])
    assert third is not first
    assert third == first
    assert route.call_count == 2
    assert parse_calls == 2


@pytest.mark.asyncio
@respx.mock
async def test_get_download_telemetry_queries_only_non_seeding_filters_and_dedupes():
    """get_download_telemetry must query downloading, paused, errored, moving, and checking filters (never unfiltered)."""
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=sid-1; HttpOnly; path=/"},
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=200,
        json=TRANSFER_DATA,
    )

    seen_filters: list[str | None] = []
    by_filter = {
        "downloading": [
            {
                "hash": "dl-1",
                "name": "Active.Movie.2024.1080p",
                "progress": 0.6,
                "dlspeed": 5242880,
                "upspeed": 0,
                "eta": 300,
                "state": "downloading",
                "size": 1000000000,
                "downloaded": 600000000,
            },
            {
                "hash": "stalled-1",
                "name": "Stalled.Show.S01E01",
                "progress": 0.2,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "stalledDL",
                "size": 500000000,
                "downloaded": 100000000,
            },
        ],
        "paused": [
            {
                "hash": "paused-dl",
                "name": "Paused.Movie.2024",
                "progress": 0.4,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "pausedDL",
                "size": 1000000000,
                "downloaded": 400000000,
            },
            {
                "hash": "stopped-dl",
                "name": "Stopped.Movie.2025",
                "progress": 0.3,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "stoppedDL",
                "size": 1000000000,
                "downloaded": 300000000,
            },
            {
                "hash": "completed-paused",
                "name": "Completed.Movie.2020",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "pausedUP",
                "size": 1000000000,
                "downloaded": 1000000000,
            },
            {
                "hash": "completed-stopped",
                "name": "Stopped.Completed.Movie.2020",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "stoppedUP",
                "size": 1000000000,
                "downloaded": 1000000000,
            },
        ],
        "errored": [
            {
                "hash": "err-1",
                "name": "Errored.Movie.2024",
                "progress": 0.1,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "error",
                "size": 1000000000,
                "downloaded": 100000000,
            },
            # Overlap with downloading batch to verify deduplication by hash.
            {
                "hash": "DL-1",
                "name": "Active.Movie.2024.1080p",
                "progress": 0.6,
                "dlspeed": 5242880,
                "upspeed": 0,
                "eta": 300,
                "state": "downloading",
                "size": 1000000000,
                "downloaded": 600000000,
            },
        ],
        "moving": [
            {
                "hash": "moving-1",
                "name": "Moving.Movie.2025.1080p",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "moving",
                "size": 2000000000,
                "downloaded": 2000000000,
            },
        ],
        "checking": [
            {
                "hash": "checking-up-1",
                "name": "CheckingUP.Movie.2025.1080p",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "checkingUP",
                "size": 2000000000,
                "downloaded": 2000000000,
            },
            {
                "hash": "checking-resume-1",
                "name": "CheckingResume.Movie.2025.1080p",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "checkingResumeData",
                "size": 2000000000,
                "downloaded": 2000000000,
            },
            # Overlap with moving batch to verify case-insensitive hash deduplication.
            {
                "hash": "MOVING-1",
                "name": "Moving.Movie.2025.1080p",
                "progress": 1.0,
                "dlspeed": 0,
                "upspeed": 0,
                "eta": 8640000,
                "state": "moving",
                "size": 2000000000,
                "downloaded": 2000000000,
            },
        ],
    }

    def _responder(request):
        flt = request.url.params.get("filter")
        seen_filters.append(flt)
        assert flt in by_filter, f"Unexpected unfiltered or unknown filter query: {flt!r}"
        return httpx.Response(200, json=by_filter[flt])

    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)

    telemetry = await qbittorrent.get_download_telemetry()
    assert set(seen_filters) == {"downloading", "paused", "errored", "moving", "checking"}
    assert len(seen_filters) == 5

    by_hash = {d["hash"].lower(): d for d in telemetry["downloads"]}
    assert set(by_hash) == {
        "dl-1",
        "stalled-1",
        "paused-dl",
        "stopped-dl",
        "err-1",
        "moving-1",
        "checking-up-1",
        "checking-resume-1",
    }
    assert by_hash["moving-1"]["state"] == "moving"
    assert by_hash["moving-1"]["progress"] == 100.0
    assert by_hash["checking-up-1"]["state"] == "checking"
    assert by_hash["checking-up-1"]["progress"] == 100.0
    assert by_hash["checking-resume-1"]["state"] == "checking"
    assert by_hash["checking-resume-1"]["progress"] == 100.0
    assert telemetry["active_count"] == 8


# --------------------------------------------------------------------------
# Auth-failure cooldown, cookieless HTTP pool, and deadline budget tests
# --------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "body"),
    [
        (403, "Forbidden"),
        (200, "Fails."),
    ],
)
@respx.mock
async def test_login_auth_cooldown_pauses_below_five_attempts(status_code, body):
    """Repeated HTTP 403 or HTTP 200 'Fails.' responses stop hitting /login during cooldown."""
    client = QBittorrentClient(
        base_url=MOCK_QB_URL,
        username="admin",
        password="super-secret-password",
    )
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=status_code,
        text=body,
    )

    assert AUTH_FAILURE_THRESHOLD < 5

    for _ in range(6):
        with pytest.raises(IntegrationError) as exc_info:
            await client.request_qb("GET", "/api/v2/transfer/info")
        exc = exc_info.value
        assert exc.status_code == 403
        assert format_service_unavailable_reason("qBittorrent", exc) == (
            "qBittorrent authentication failed"
        )
        assert "super-secret-password" not in str(exc)
        assert "super-secret-password" not in exc.public_message

    assert login_route.call_count == AUTH_FAILURE_THRESHOLD
    assert client._sid is None


@pytest.mark.asyncio
@respx.mock
async def test_auth_cooldown_resumes_after_expiry_and_resets_on_success(monkeypatch):
    """Cooldown fails fast with 403, probes once on expiry, and resets on login success."""
    from app.integrations import qbittorrent as qb_mod

    now = [1000.0]
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="wrong")
    responses = [
        *[httpx.Response(200, text="Fails.") for _ in range(AUTH_FAILURE_THRESHOLD)],
        # First probe after cooldown expiry also fails -> immediately re-enters cooldown.
        httpx.Response(403, text="Forbidden"),
        # Second probe after cooldown expiry succeeds -> resets cooldown.
        httpx.Response(
            200,
            text="Ok.",
            headers={"set-cookie": "SID=recovered-sid-999; HttpOnly; path=/"},
        ),
    ]
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").mock(side_effect=responses)

    # Trigger cooldown.
    for _ in range(AUTH_FAILURE_THRESHOLD):
        with pytest.raises(IntegrationError) as exc_info:
            await client._login()
        assert exc_info.value.status_code == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # Still within cooldown -> fails fast without hitting network.
    now[0] += AUTH_FAILURE_COOLDOWN / 2
    with pytest.raises(IntegrationError) as exc_info:
        await client._ensure_auth()
    assert exc_info.value.status_code == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # Cooldown expires -> single probe fails and re-enters cooldown immediately.
    now[0] += AUTH_FAILURE_COOLDOWN
    with pytest.raises(IntegrationError) as exc_info:
        await client._login()
    assert exc_info.value.status_code == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1

    with pytest.raises(IntegrationError) as exc_info:
        await client._login()
    assert exc_info.value.status_code == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1

    # Cooldown expires again -> probe succeeds and clears failure count.
    now[0] += AUTH_FAILURE_COOLDOWN + 1.0
    assert await client._login() is True
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 2
    assert client._sid == "recovered-sid-999"
    assert client._auth_failures == 0
    assert client._auth_cooldown_until is None


@pytest.mark.asyncio
@respx.mock
async def test_auth_cooldown_resets_when_credentials_change():
    """Updating qBittorrent credentials clears any active auth-failure cooldown."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="bad-password")
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login")
    login_route.side_effect = [
        *[httpx.Response(403, text="Fails.") for _ in range(AUTH_FAILURE_THRESHOLD)],
        httpx.Response(
            200,
            text="Ok.",
            headers={"set-cookie": "SID=fresh-creds-sid; HttpOnly; path=/"},
        ),
    ]

    for _ in range(AUTH_FAILURE_THRESHOLD + 1):
        with pytest.raises(IntegrationError) as exc_info:
            await client._login()
        assert exc_info.value.status_code == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # Update password -> cooldown resets automatically and login proceeds immediately.
    client.password = "good-password"
    assert await client._login() is True
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1
    assert client._sid == "fresh-creds-sid"
    assert client._auth_failures == 0
    assert client._auth_cooldown_until is None


@pytest.mark.asyncio
@respx.mock
async def test_login_auth_rejection_does_not_record_breaker_success():
    """HTTP 403 or 'Fails.' login rejections must not falsely mark the circuit breaker healthy."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="wrong")
    respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").mock(
        side_effect=[
            httpx.Response(200, text="Fails."),
            httpx.Response(403, text="Forbidden"),
            httpx.Response(
                200,
                text="Ok.",
                headers={"set-cookie": "SID=ok-sid; HttpOnly; path=/"},
            ),
        ]
    )

    # Prior transport failures should not be wiped out by an auth rejection.
    client.breaker.record_failure()
    client.breaker.record_failure()
    assert client.breaker.failures == 2

    with pytest.raises(IntegrationError) as exc_info:
        await client._login()
    assert exc_info.value.status_code == 403
    assert client.breaker.failures == 2

    # Open the breaker and let its cooldown elapse so the next call is a half-open probe.
    client.breaker.record_failure()
    assert client.breaker.state == "open"
    client.breaker.opened_at = (client.breaker.opened_at or 0.0) - (client.breaker.cooldown + 1)

    with pytest.raises(IntegrationError) as exc_info:
        await client._login()
    assert exc_info.value.status_code == 403
    assert client.breaker.state == "open"
    assert client.breaker.failures == 3

    # A genuinely successful login closes the half-open breaker cleanly.
    client.password = "correct"
    assert await client._login() is True
    assert client.breaker.state == "closed"
    assert client.breaker.failures == 0


@pytest.mark.asyncio
@respx.mock
async def test_request_qb_skips_relogin_when_ensure_auth_already_logged_in():
    """Do not re-login on 401/403 if _ensure_auth already performed a fresh login in the same call."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=brand-new-sid; HttpOnly; path=/"},
    )
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").respond(
        status_code=403,
        text="Forbidden",
    )

    with pytest.raises(IntegrationError) as exc_info:
        await client.request_qb("GET", "/api/v2/transfer/info")

    assert exc_info.value.status_code == 403
    assert login_route.call_count == 1
    assert transfer_route.call_count == 1


@pytest.mark.asyncio
async def test_request_qb_enforces_shared_deadline_budget(monkeypatch):
    """request_qb caps per-attempt timeouts to its shared deadline and skips re-login when exhausted."""
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    assert QB_REQUEST_DEADLINE_SECONDS < 15.0

    now = [500.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    captured: list[tuple[str, str, httpx.Timeout]] = []

    class _StubClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            timeout = kwargs["timeout"]
            captured.append((method, url, timeout))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/auth/login"):
                # Simulate slow re-login consuming 4.0s.
                now[0] += 4.0
                return httpx.Response(
                    200,
                    text="Ok.",
                    headers={"set-cookie": "SID=refreshed-sid; HttpOnly; path=/"},
                    request=req,
                )
            if len(captured) == 1:
                # Primary request consumes 5.0s and returns 403 (expired session).
                now[0] += 5.0
                return httpx.Response(403, text="Forbidden", request=req)
            # Retry request succeeds within the remaining 3.0s budget.
            now[0] += 1.0
            return httpx.Response(200, json=TRANSFER_DATA, request=req)

    async def fake_get_client():
        return _StubClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "stale-sid"

    result = await client.request_qb("GET", "/api/v2/transfer/info")
    assert result["connection_status"] == "connected"
    assert len(captured) == 3

    # Primary request starts with full 12s budget -> read=6.0, connect=3.0.
    assert captured[0][2].read == pytest.approx(6.0)
    assert captured[0][2].connect == pytest.approx(3.0)
    # Re-login starts with 7.0s remaining -> read=6.0, connect=3.0.
    assert captured[1][2].read == pytest.approx(6.0)
    assert captured[1][2].connect == pytest.approx(3.0)
    # Retry starts with only 3.0s remaining -> capped to <= 3.0s.
    assert captured[2][2].read == pytest.approx(3.0)
    assert captured[2][2].connect == pytest.approx(3.0)
    assert now[0] - 500.0 <= QB_REQUEST_DEADLINE_SECONDS

    # Now verify that when the primary request exhausts the entire deadline,
    # re-login and retry are skipped completely.
    captured.clear()
    now[0] = 600.0

    class _ExhaustingClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((method, url, kwargs["timeout"]))
            now[0] += QB_REQUEST_DEADLINE_SECONDS + 0.5
            return httpx.Response(403, text="Forbidden")

    async def fake_exhausting_client():
        return _ExhaustingClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_exhausting_client)

    client._sid = "stale-sid-2"
    with pytest.raises(IntegrationError) as exc_info:
        await client.request_qb("GET", "/api/v2/transfer/info")
    assert exc_info.value.status_code == 403
    assert len(captured) == 1


@pytest.mark.asyncio
@respx.mock
async def test_shared_http_client_does_not_leak_sid_cookie_to_same_host_service():
    """After qBittorrent login sets SID, another same-host service must not receive a Cookie header."""
    await close_http_client()
    try:
        qb_client = QBittorrentClient(
            base_url="http://media-lan-host:8080",
            username="admin",
            password="adminadmin",
        )
        respx.post("http://media-lan-host:8080/api/v2/auth/login").respond(
            status_code=200,
            text="Ok.",
            headers={"set-cookie": "SID=qb-only-secret-sid; HttpOnly; path=/"},
        )
        radarr_route = respx.get("http://media-lan-host:7878/api/v3/system/status").respond(
            status_code=200,
            json={"version": "5.0"},
        )

        assert await qb_client._login() is True
        assert qb_client._sid == "qb-only-secret-sid"

        http_client = await get_http_client()
        assert len(http_client.cookies) == 0

        resp = await http_client.get("http://media-lan-host:7878/api/v3/system/status")
        assert resp.status_code == 200
        assert radarr_route.call_count == 1
        sent_cookie = radarr_route.calls[0].request.headers.get("cookie")
        assert sent_cookie is None
    finally:
        await close_http_client()


@pytest.mark.asyncio
@respx.mock
async def test_relogin_after_401_403_does_not_send_stale_sid_cookie():
    """Clearing self._sid on 401/403 must not send a stale SID cookie on the re-login POST."""
    await close_http_client()
    try:
        client = QBittorrentClient(
            base_url=MOCK_QB_URL,
            username="admin",
            password="adminadmin",
        )
        login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").mock(
            side_effect=[
                httpx.Response(
                    200,
                    text="Ok.",
                    headers={"set-cookie": "SID=stale-sid-111; HttpOnly; path=/"},
                ),
                httpx.Response(
                    200,
                    text="Ok.",
                    headers={"set-cookie": "SID=fresh-sid-222; HttpOnly; path=/"},
                ),
            ]
        )
        transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(
            side_effect=[
                httpx.Response(200, json=TRANSFER_DATA),
                httpx.Response(403, text="Forbidden"),
                httpx.Response(200, json=TRANSFER_DATA),
            ]
        )

        # Initial login populates SID=stale-sid-111.
        await client.request_qb("GET", "/api/v2/transfer/info")
        assert client._sid == "stale-sid-111"

        # Next call hits 403 -> clears _sid -> re-logs in -> retries with fresh SID.
        data = await client.request_qb("GET", "/api/v2/transfer/info")
        assert data["connection_status"] == "connected"
        assert client._sid == "fresh-sid-222"
        assert login_route.call_count == 2
        assert transfer_route.call_count == 3

        # Re-login POST must NOT carry stale SID cookie from either header or shared jar.
        assert login_route.calls[1].request.headers.get("cookie") is None
        # Retried GET must carry only the refreshed SID cookie.
        assert transfer_route.calls[2].request.headers.get("cookie") == "SID=fresh-sid-222"
    finally:
        await close_http_client()


@pytest.mark.asyncio
@pytest.mark.parametrize("method_name", ["delete_torrent", "resume_torrent", "reannounce_torrent"])
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: ServiceMaintenanceError("qbittorrent"),
        lambda: CircuitBreakerOpenError("qbittorrent", retry_after=25),
    ],
    ids=["maintenance", "circuit_breaker"],
)
async def test_torrent_actions_propagate_maintenance_and_breaker_without_warnings(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    method_name: str,
    exc_factory,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")
    expected = exc_factory()

    async def fail_request_qb(*args, **kwargs):
        raise expected

    monkeypatch.setattr(client, "request_qb", fail_request_qb)

    with caplog.at_level(logging.WARNING, logger="app.integrations.qbittorrent"):
        with pytest.raises(type(expected)) as exc_info:
            await getattr(client, method_name)("hash-abc123")

    assert exc_info.value is expected
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fallback_exc",
    [
        None,
        ServiceMaintenanceError("qbittorrent"),
        CircuitBreakerOpenError("qbittorrent", retry_after=19),
    ],
    ids=["fallback_succeeds", "fallback_maintenance", "fallback_circuit_breaker"],
)
async def test_resume_torrent_404_fallback_and_error_propagation(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    fallback_exc,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")
    paths: list[str] = []

    async def fake_request_qb(method: str, path: str, **kwargs):
        paths.append(path)
        if path == "/api/v2/torrents/resume":
            raise IntegrationError("qbittorrent", "Not Found", status_code=404)
        if fallback_exc is not None:
            raise fallback_exc
        return ""

    monkeypatch.setattr(client, "request_qb", fake_request_qb)

    with caplog.at_level(logging.WARNING, logger="app.integrations.qbittorrent"):
        if fallback_exc is None:
            assert await client.resume_torrent("hash-v5") is True
        else:
            with pytest.raises(type(fallback_exc)) as exc_info:
                await client.resume_torrent("hash-v5")
            assert exc_info.value is fallback_exc

    assert paths == ["/api/v2/torrents/resume", "/api/v2/torrents/start"]
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.asyncio
@pytest.mark.parametrize("method_name", ["resume_torrent", "reannounce_torrent"])
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: IntegrationError("qbittorrent", "HTTP 403: Forbidden", status_code=403),
        lambda: IntegrationError("qbittorrent", "HTTP 500: Internal Server Error", status_code=500),
        lambda: IntegrationError("qbittorrent", "timed out: ReadTimeout"),
        lambda: IntegrationError("qbittorrent", "timed out: request deadline exceeded"),
    ],
    ids=["http_403", "http_500", "timeout", "deadline_exceeded"],
)
async def test_resume_and_reannounce_propagate_upstream_integration_errors(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    method_name: str,
    exc_factory,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")
    expected = exc_factory()

    async def fail_request_qb(*args, **kwargs):
        raise expected

    monkeypatch.setattr(client, "request_qb", fail_request_qb)

    with caplog.at_level(logging.WARNING, logger="app.integrations.qbittorrent"):
        with pytest.raises(IntegrationError) as exc_info:
            await getattr(client, method_name)("hash-upstream-err")

    assert exc_info.value is expected
    assert exc_info.value.status_code == expected.status_code
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [403, 500])
async def test_resume_torrent_404_fallback_propagates_start_integration_error(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")
    paths: list[str] = []
    expected = IntegrationError("qbittorrent", f"HTTP {status_code}", status_code=status_code)

    async def fake_request_qb(method: str, path: str, **kwargs):
        paths.append(path)
        if path == "/api/v2/torrents/resume":
            raise IntegrationError("qbittorrent", "Not Found", status_code=404)
        raise expected

    monkeypatch.setattr(client, "request_qb", fake_request_qb)

    with pytest.raises(IntegrationError) as exc_info:
        await client.resume_torrent("hash-v5-err")

    assert exc_info.value is expected
    assert paths == ["/api/v2/torrents/resume", "/api/v2/torrents/start"]


@pytest.mark.asyncio
@pytest.mark.parametrize("method_name", ["delete_torrent", "resume_torrent", "reannounce_torrent"])
async def test_torrent_actions_generic_error_returns_false_and_redacts_secrets(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    method_name: str,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")

    async def fail_with_secret(*args, **kwargs):
        raise RuntimeError("upstream failed: ?password=super-secret-pw&apikey=my-secret-key")

    monkeypatch.setattr(client, "request_qb", fail_with_secret)

    with caplog.at_level(logging.WARNING, logger="app.integrations.qbittorrent"):
        result = await getattr(client, method_name)("hash-secret")

    assert result is False
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "super-secret-pw" not in warnings[0]
    assert "my-secret-key" not in warnings[0]
    assert "[redacted]" in warnings[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("method_name", ["resume_torrent", "reannounce_torrent"])
async def test_resume_and_reannounce_empty_hash_return_false_without_request(
    monkeypatch: pytest.MonkeyPatch,
    method_name: str,
):
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="secret")
    called = False

    async def fail_if_called(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("request_qb should not be called for empty hash")

    monkeypatch.setattr(client, "request_qb", fail_if_called)

    assert await getattr(client, method_name)("") is False
    assert await getattr(client, method_name)("   ") is False
    assert called is False


def test_merge_torrents_by_hash_deduplicates_case_insensitively_preserving_first_seen():
    from app.integrations.qbittorrent import merge_torrents_by_hash

    first = {"hash": "  ABC123 ", "name": "first-seen"}
    unique_a = {"hash": "def456", "name": "unique-a"}
    duplicate_lower = {"hash": "abc123", "name": "duplicate-lower"}
    duplicate_upper = {"hash": "DEF456", "name": "duplicate-upper"}
    unique_b = {"hash": "789ghi", "name": "unique-b"}

    merged = merge_torrents_by_hash(
        [first, unique_a],
        (duplicate_lower, unique_b),
        (item for item in [duplicate_upper]),
    )

    assert merged == [first, unique_a, unique_b]
    assert merged[0] is first
    assert merged[1] is unique_a
    assert merged[2] is unique_b


def test_merge_torrents_by_hash_skips_non_dicts_and_retains_multiple_hashless_entries():
    from app.integrations.qbittorrent import merge_torrents_by_hash

    missing_hash = {"name": "no-hash-key"}
    blank_hash = {"hash": "   ", "name": "blank-hash"}
    none_hash = {"hash": None, "name": "none-hash"}
    valid = {"hash": "a1b2", "name": "valid"}

    merged = merge_torrents_by_hash(
        [None, "not-a-dict", 42, missing_hash, valid],
        [["nested"], blank_hash, {"hash": "A1B2", "name": "dup"}, none_hash],
    )

    assert merged == [missing_hash, valid, blank_hash, none_hash]


def test_merge_torrents_by_hash_handles_empty_batches():
    from app.integrations.qbittorrent import merge_torrents_by_hash

    assert merge_torrents_by_hash() == []
    assert merge_torrents_by_hash([], (), []) == []


# --------------------------------------------------------------------------
# Re-login coalescing, bounded chunk fan-out, and inherited deadline tests
# --------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_four_concurrent_401_403_coalesce_failed_auth_relogin():
    """Four concurrent 401/403 responses for the same SID trigger _login() once when auth fails."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="wrong-password")
    client._sid = "expired-telemetry-sid"

    expired_seen = 0
    all_expired = asyncio.Event()

    async def handle_expired(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        assert request.headers.get("cookie") == "SID=expired-telemetry-sid"
        expired_seen += 1
        status = 401 if expired_seen % 2 == 1 else 403
        if expired_seen == 4:
            all_expired.set()
        else:
            await all_expired.wait()
        return httpx.Response(status_code=status, text="Unauthorized" if status == 401 else "Forbidden")

    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=403,
        text="Fails.",
    )
    respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(side_effect=handle_expired)
    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=handle_expired)

    results = await asyncio.gather(
        client.request_qb("GET", "/api/v2/transfer/info"),
        client.request_qb("GET", "/api/v2/torrents/info", params={"filter": "downloading"}),
        client.request_qb("GET", "/api/v2/torrents/info", params={"filter": "paused"}),
        client.request_qb("GET", "/api/v2/torrents/info", params={"filter": "errored"}),
        return_exceptions=True,
    )

    assert len(results) == 4
    for result in results:
        assert isinstance(result, IntegrationError)
        assert result.status_code == 403
        assert "Authentication failed" in str(result)

    assert login_route.call_count == 1
    assert client._auth_failures == 1
    assert client._auth_cooldown_until is None
    assert client._sid is None


@pytest.mark.asyncio
@respx.mock
async def test_four_concurrent_401_403_coalesce_successful_relogin_in_telemetry():
    """get_download_telemetry (1 transfer + 5 filter calls) re-authenticates once and reuses the new SID."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "expired-telemetry-sid"

    total_concurrent = 1 + len(NON_SEEDING_TORRENT_FILTERS)
    expired_seen = 0
    all_expired = asyncio.Event()

    async def handle_transfer(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-telemetry-sid":
            expired_seen += 1
            if expired_seen == total_concurrent:
                all_expired.set()
            else:
                await all_expired.wait()
            return httpx.Response(status_code=401, text="Unauthorized")
        assert request.headers.get("cookie") == "SID=fresh-telemetry-sid"
        return httpx.Response(status_code=200, json=TRANSFER_DATA)

    async def handle_torrents(request: httpx.Request) -> httpx.Response:
        nonlocal expired_seen
        if request.headers.get("cookie") == "SID=expired-telemetry-sid":
            expired_seen += 1
            if expired_seen == total_concurrent:
                all_expired.set()
            else:
                await all_expired.wait()
            return httpx.Response(status_code=403, text="Forbidden")
        assert request.headers.get("cookie") == "SID=fresh-telemetry-sid"
        flt = request.url.params.get("filter")
        return httpx.Response(status_code=200, json=[TORRENTS_DATA[0]] if flt == "downloading" else [])

    login_route = respx.post(f"{MOCK_QB_URL}/api/v2/auth/login").respond(
        status_code=200,
        text="Ok.",
        headers={"set-cookie": "SID=fresh-telemetry-sid; HttpOnly; path=/"},
    )
    transfer_route = respx.get(f"{MOCK_QB_URL}/api/v2/transfer/info").mock(side_effect=handle_transfer)
    torrents_route = respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=handle_torrents)

    telemetry = await client.get_download_telemetry()
    assert telemetry["available"] is True
    assert telemetry["active_count"] == 1
    assert login_route.call_count == 1
    assert transfer_route.call_count == 2
    assert torrents_route.call_count == 2 * len(NON_SEEDING_TORRENT_FILTERS)
    assert client._sid == "fresh-telemetry-sid"


@pytest.mark.asyncio
async def test_get_torrents_hash_chunks_bounded_concurrency(monkeypatch):
    """_get_torrents_cached bounds hash-chunk fan-out to QB_TORRENT_HASH_CHUNK_CONCURRENCY."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "valid-sid"

    in_flight = 0
    max_in_flight = 0
    chunk_calls = 0

    async def fake_fetch(filter_status: str | None = None, hashes: tuple[str, ...] | None = None):
        nonlocal in_flight, max_in_flight, chunk_calls
        chunk_calls += 1
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            return [{"hash": h, "name": f"Torrent.{h}"} for h in (hashes or ())]
        finally:
            in_flight -= 1

    monkeypatch.setattr(client, "_fetch_torrents_request", fake_fetch)

    total_chunks = QB_TORRENT_HASH_CHUNK_CONCURRENCY * 3
    requested = [f"h{i:04d}" for i in range(TORRENT_HASH_CHUNK_SIZE * total_chunks)]
    result = await client.get_torrents(hashes=requested)

    assert chunk_calls == total_chunks
    assert 1 < max_in_flight <= QB_TORRENT_HASH_CHUNK_CONCURRENCY
    assert len(result) == len(requested)
    assert {t["hash"] for t in result} == set(requested)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outage_exc",
    [
        ServiceMaintenanceError("qbittorrent"),
        CircuitBreakerOpenError("qbittorrent", retry_after=30),
    ],
    ids=["maintenance", "circuit_breaker"],
)
async def test_get_torrents_hash_chunks_aborts_remaining_on_outage(monkeypatch, outage_exc):
    """_get_torrents_cached aborts remaining chunks and propagates maintenance/breaker errors."""
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "valid-sid"

    launched = 0

    async def fake_fetch(filter_status: str | None = None, hashes: tuple[str, ...] | None = None):
        nonlocal launched
        launched += 1
        if launched == 1:
            raise outage_exc
        await asyncio.sleep(0.01)
        return [{"hash": h} for h in (hashes or ())]

    monkeypatch.setattr(client, "_fetch_torrents_request", fake_fetch)

    total_chunks = QB_TORRENT_HASH_CHUNK_CONCURRENCY * 4
    requested = [f"h{i:04d}" for i in range(TORRENT_HASH_CHUNK_SIZE * total_chunks)]

    with pytest.raises(type(outage_exc)) as exc_info:
        await client.get_torrents(hashes=requested)

    assert exc_info.value is outage_exc
    assert launched <= QB_TORRENT_HASH_CHUNK_CONCURRENCY
    assert launched < total_chunks


@pytest.mark.asyncio
async def test_request_qb_inherits_active_deadline_var(monkeypatch):
    """request_qb reuses an active scoped_request_deadline instead of allocating a fresh 12s budget."""
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [1000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    captured_timeouts: list[httpx.Timeout] = []

    class _StubClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured_timeouts.append(kwargs["timeout"])
            return httpx.Response(200, json=TRANSFER_DATA, request=httpx.Request(method, url))

    async def fake_get_client():
        return _StubClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "valid-sid"

    with scoped_request_deadline(2.5):
        res = await client.request_qb("GET", "/api/v2/transfer/info")

    assert res["connection_status"] == "connected"
    assert len(captured_timeouts) == 1
    assert captured_timeouts[0].read == pytest.approx(2.5)
    assert captured_timeouts[0].connect == pytest.approx(2.5)


@pytest.mark.asyncio
async def test_resume_torrent_404_fallback_shares_single_deadline(monkeypatch):
    """resume_torrent scopes one 12s deadline across /resume and its 404 fallback /start."""
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [2000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    captured: list[tuple[str, httpx.Timeout]] = []

    class _FallbackClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/torrents/resume"):
                now[0] += 9.5
                return httpx.Response(404, text="Not Found", request=req)
            now[0] += 1.0
            return httpx.Response(200, text="", request=req)

    async def fake_get_client():
        return _FallbackClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "valid-sid"

    assert await client.resume_torrent("hash-v5") is True
    assert len(captured) == 2
    assert captured[0][0].endswith("/api/v2/torrents/resume")
    assert captured[1][0].endswith("/api/v2/torrents/start")
    # /start must be capped to the remaining 2.5s of the shared 12.0s deadline.
    assert captured[1][1].read == pytest.approx(QB_REQUEST_DEADLINE_SECONDS - 9.5)
    assert captured[1][1].connect == pytest.approx(QB_REQUEST_DEADLINE_SECONDS - 9.5)

    # When /resume exhausts the full 12.0s budget, /start must abort without issuing HTTP traffic.
    captured.clear()
    now[0] = 2100.0

    class _ExhaustingClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            now[0] += QB_REQUEST_DEADLINE_SECONDS + 0.5
            return httpx.Response(404, text="Not Found", request=httpx.Request(method, url))

    async def fake_exhausting_client():
        return _ExhaustingClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_exhausting_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client.resume_torrent("hash-v5-slow")
    assert "deadline" in str(exc_info.value).lower() or "timed out" in str(exc_info.value).lower()
    assert len(captured) == 1
    assert captured[0][0].endswith("/api/v2/torrents/resume")


@pytest.mark.asyncio
async def test_set_speed_limits_mode_404_fallback_shares_single_deadline(monkeypatch):
    """set_speed_limits_mode scopes one 12s deadline across all 3 404-fallback steps."""
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [3000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    captured: list[tuple[str, httpx.Timeout]] = []

    class _ThreeStepClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/transfer/setSpeedLimitsMode"):
                now[0] += 5.0
                return httpx.Response(404, text="Not Found", request=req)
            if url.endswith("/api/v2/transfer/speedLimitsMode"):
                now[0] += 5.0
                return httpx.Response(200, text="0", request=req)
            now[0] += 1.0
            return httpx.Response(200, text="", request=req)

    async def fake_get_client():
        return _ThreeStepClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = "valid-sid"

    assert await client.set_speed_limits_mode(1) is True
    assert len(captured) == 3
    assert captured[0][0].endswith("/api/v2/transfer/setSpeedLimitsMode")
    assert captured[1][0].endswith("/api/v2/transfer/speedLimitsMode")
    assert captured[2][0].endswith("/api/v2/transfer/toggleSpeedLimitsMode")
    # Step 3 starts with only 2.0s remaining out of the shared 12.0s deadline.
    assert captured[2][1].read == pytest.approx(2.0)
    assert captured[2][1].connect == pytest.approx(2.0)
    assert now[0] - 3000.0 <= QB_REQUEST_DEADLINE_SECONDS

    # If steps 1 and 2 exhaust the 12.0s budget, step 3 must fail fast without a network call.
    captured.clear()
    now[0] = 3100.0

    class _ExhaustingThreeStepClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/transfer/setSpeedLimitsMode"):
                now[0] += 6.5
                return httpx.Response(404, text="Not Found", request=req)
            if url.endswith("/api/v2/transfer/speedLimitsMode"):
                now[0] += 6.0
                return httpx.Response(200, text="0", request=req)
            raise AssertionError("toggleSpeedLimitsMode should not be called after deadline")

    async def fake_exhausting_client():
        return _ExhaustingThreeStepClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_exhausting_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client.set_speed_limits_mode(1)
    assert "timed out" in str(exc_info.value).lower()
    assert len(captured) == 2


@pytest.mark.asyncio
async def test_download_telemetry_and_non_seeding_include_cold_auth_in_shared_deadline(monkeypatch):
    """get_download_telemetry and get_non_seeding_torrents_summary include cold _ensure_auth inside the 12s budget and tighten to outer scopes."""
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [4000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])

    captured: list[tuple[str, httpx.Timeout]] = []

    class _ColdAuthClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/auth/login"):
                now[0] += 8.0
                return httpx.Response(200, text="Ok.", headers={"set-cookie": "SID=cold-sid"}, request=req)
            if url.endswith("/api/v2/transfer/info"):
                return httpx.Response(200, json=TRANSFER_DATA, request=req)
            return httpx.Response(200, json=[], request=req)

    async def fake_get_client():
        return _ColdAuthClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    # 1. get_download_telemetry: cold login takes 8.0s -> transfer + torrent queries get only 4.0s remaining.
    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = None
    telemetry = await client.get_download_telemetry()
    assert telemetry["available"] is True
    assert captured[0][0].endswith("/api/v2/auth/login")
    assert captured[0][1].read == pytest.approx(6.0)
    follow_up_timeouts = [t for url, t in captured[1:]]
    assert len(follow_up_timeouts) == 1 + len(qb_mod.NON_SEEDING_TORRENT_FILTERS)  # transfer/info + non-seeding filters
    for t in follow_up_timeouts:
        assert t.read == pytest.approx(4.0)
        assert t.connect == pytest.approx(3.0)

    # 2. get_non_seeding_torrents_summary inside a shorter 5.0s outer deadline tightens both login and queries.
    captured.clear()
    now[0] = 4100.0
    client2 = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client2._sid = None

    class _TightColdAuthClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/auth/login"):
                now[0] += 3.0
                return httpx.Response(200, text="Ok.", headers={"set-cookie": "SID=tight-sid"}, request=req)
            return httpx.Response(200, json=[], request=req)

    async def fake_tight_client():
        return _TightColdAuthClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_tight_client)

    with scoped_request_deadline(5.0):
        torrents = await client2.get_non_seeding_torrents_summary()

    assert torrents == []
    assert captured[0][0].endswith("/api/v2/auth/login")
    assert captured[0][1].read == pytest.approx(5.0)
    assert len(captured) == 1 + len(qb_mod.NON_SEEDING_TORRENT_FILTERS)  # login + non-seeding filters
    for _url, t in captured[1:]:
        assert t.read == pytest.approx(2.0)
        assert t.connect == pytest.approx(2.0)


@pytest.mark.asyncio
async def test_get_torrents_cached_chunked_shares_single_deadline_across_auth_and_chunks(monkeypatch):
    """_get_torrents_cached over >50 hashes shares one 12s deadline across _ensure_auth and all chunks, skipping expired chunks."""
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [5000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    captured: list[tuple[str, httpx.Timeout]] = []

    class _ChunkedClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/auth/login"):
                now[0] += 9.0
                return httpx.Response(200, text="Ok.", headers={"set-cookie": "SID=chunk-sid"}, request=req)
            # Each torrent chunk sees the remaining 3.0s budget from the shared 12s deadline.
            return httpx.Response(200, json=[], request=req)

    async def fake_get_client():
        return _ChunkedClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_get_client)

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client._sid = None
    hashes = tuple(f"h{i:04d}" for i in range(TORRENT_HASH_CHUNK_SIZE * 2 + 10))  # 3 chunks

    result = await client._get_torrents_cached(None, hashes)
    assert result == []
    assert captured[0][0].endswith("/api/v2/auth/login")
    assert len(captured) == 4  # 1 login + 3 chunks
    for _url, t in captured[1:]:
        assert t.read == pytest.approx(3.0)
        assert t.connect == pytest.approx(3.0)

    # When cold auth + first wave exhaust the deadline, remaining chunks are skipped and IntegrationError is raised.
    captured.clear()
    now[0] = 5200.0
    client2 = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    client2._sid = None
    total_chunks = QB_TORRENT_HASH_CHUNK_CONCURRENCY * 3
    many_hashes = tuple(f"m{i:04d}" for i in range(TORRENT_HASH_CHUNK_SIZE * total_chunks))

    class _ExpiringChunkClient:
        async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
            captured.append((url, kwargs["timeout"]))
            req = httpx.Request(method, url)
            if url.endswith("/api/v2/auth/login"):
                now[0] += 10.0
                return httpx.Response(200, text="Ok.", headers={"set-cookie": "SID=chunk-sid-2"}, request=req)
            now[0] += 3.0
            await asyncio.sleep(0)
            return httpx.Response(200, json=[], request=req)

    async def fake_expiring_client():
        return _ExpiringChunkClient()

    monkeypatch.setattr(base_mod, "get_http_client", fake_expiring_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client2._get_torrents_cached(None, many_hashes)

    assert "timed out" in str(exc_info.value).lower()
    chunk_calls = [u for u, _ in captured if u.endswith("/api/v2/torrents/info")]
    assert len(chunk_calls) < total_chunks


@pytest.mark.asyncio
async def test_delete_torrents_fallback_skips_pending_items_after_deadline(monkeypatch):
    """QBittorrentClient.delete_torrents fallback passes the active deadline to run_bounded_batch and skips expired items."""
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod
    from app.integrations import qbittorrent as qb_mod

    now = [6000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(qb_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    client = QBittorrentClient(base_url=MOCK_QB_URL, username="admin", password="adminadmin")
    attempted: list[str] = []

    async def fake_delete_torrent(torrent_hash: str, delete_files: bool = True) -> bool:
        attempted.append(torrent_hash)
        now[0] += 3.0
        await asyncio.sleep(0)
        return True

    monkeypatch.setattr(client, "delete_torrent", fake_delete_torrent)

    hashes = [f"del{i:03d}" for i in range(12)]
    with scoped_request_deadline(2.0):
        ok = await client.delete_torrents(hashes)

    assert ok is False
    assert len(attempted) >= 1
    assert len(attempted) < len(hashes)







