"""Tests for qBittorrent integration, download telemetry, and agent tool."""

from __future__ import annotations

import asyncio

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.agent.handlers import ToolContext, get_download_status
from app.config import settings
from app.integrations.base import IntegrationError, NotConfigured
from app.integrations.qbittorrent import (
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
    qbittorrent.base_url = MOCK_QB_URL
    qbittorrent.username = "admin"
    qbittorrent.password = "adminadmin"
    qbittorrent._sid = None
    qbittorrent.get_transfer_info.cache_clear()
    qbittorrent.get_torrents.cache_clear()
    yield
    qbittorrent.get_transfer_info.cache_clear()
    qbittorrent.get_torrents.cache_clear()
    qbittorrent._sid = None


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
    assert normalize_state("error") == "error"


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
    respx.get("http://plex:32400/identity").respond(status_code=200, content=b"<MediaContainer/>")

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
    import math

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
async def test_delete_torrent_http_error_returns_false():
    qbittorrent._sid = "valid-sid"
    delete_route = respx.post(f"{MOCK_QB_URL}/api/v2/torrents/delete").respond(
        status_code=500,
        text="Internal Server Error",
    )

    ok = await qbittorrent.delete_torrent("hash-dune-2", delete_files=True)
    assert ok is False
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
async def test_concurrent_session_expiry_retries_login_if_first_fails():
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
    successes = [r for r in results if not isinstance(r, Exception)]
    assert len(errors) == 1
    assert len(successes) == 1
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
    """get_download_telemetry must query downloading, paused, and errored filters (never unfiltered)."""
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
    }

    def _responder(request):
        flt = request.url.params.get("filter")
        seen_filters.append(flt)
        assert flt in by_filter, f"Unexpected unfiltered or unknown filter query: {flt!r}"
        return httpx.Response(200, json=by_filter[flt])

    respx.get(f"{MOCK_QB_URL}/api/v2/torrents/info").mock(side_effect=_responder)

    telemetry = await qbittorrent.get_download_telemetry()
    assert set(seen_filters) == {"downloading", "paused", "errored"}
    assert len(seen_filters) == 3

    returned_hashes = {d["hash"].lower() for d in telemetry["downloads"]}
    assert returned_hashes == {"dl-1", "stalled-1", "paused-dl", "stopped-dl", "err-1"}
    assert telemetry["active_count"] == 5



