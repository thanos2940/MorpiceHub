"""Regression tests for per-service failure isolation and the global IntegrationError handler."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.auth.plex_oauth import plex_tv
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.plex import plex
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.main import app
from app.models import RequestAudit, User
from app.routers.requests import build_availability_index
from app.security import PIN_COOKIE_NAME, issue_pin_cookie

MOCK_QB_URL = "http://qbittorrent-iso:8080"
MOCK_RADARR_URL = "http://radarr-iso:7878"
MOCK_SONARR_URL = "http://sonarr-iso:8989"

VIEWER_TAG_ID = 3
OTHER_TAG_ID = 9

TRANSFER_DATA = {"connection_status": "connected", "dl_info_speed": 1024, "up_info_speed": 0}

TORRENT_SEVERANCE = {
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

TORRENT_DUNE = {
    "hash": "hash-dune",
    "name": "Dune.Part.Two.2024.1080p.WEB-DL-GROUP",
    "progress": 0.5,
    "dlspeed": 4194304,
    "upspeed": 0,
    "eta": 900,
    "state": "downloading",
    "size": 8000000000,
    "total_size": 8000000000,
    "downloaded": 4000000000,
    "num_seeds": 20,
    "num_leechs": 2,
}


def _sonarr_queue_record(
    *,
    record_id: int = 21,
    tag_id: int = VIEWER_TAG_ID,
    download_id: str = "HASH-SEVERANCE",
    stuck: bool = False,
) -> dict:
    return {
        "id": record_id,
        "seriesId": 8,
        "episodeId": 88,
        "title": "Severance.S02E01.1080p.WEB-DL-FLUX",
        "downloadId": download_id,
        "size": 4000000000,
        "sizeleft": 0 if stuck else 2400000000,
        "status": "completed" if stuck else "downloading",
        "trackedDownloadStatus": "warning" if stuck else "ok",
        "trackedDownloadState": "importBlocked" if stuck else "downloading",
        "statusMessages": (
            [{"title": "Severance", "messages": ["Not enough free space to import"]}]
            if stuck
            else []
        ),
        "series": {"id": 8, "title": "Severance", "year": 2022, "tags": [tag_id]},
        "episode": {"id": 88, "seasonNumber": 2, "episodeNumber": 1},
    }


def _radarr_queue_record(*, tag_id: int = OTHER_TAG_ID, download_id: str = "HASH-DUNE") -> dict:
    return {
        "id": 11,
        "movieId": 5,
        "title": "Dune.Part.Two.2024.1080p.WEB-DL-GROUP",
        "downloadId": download_id,
        "size": 8000000000,
        "sizeleft": 4000000000,
        "status": "downloading",
        "trackedDownloadStatus": "ok",
        "trackedDownloadState": "downloading",
        "statusMessages": [],
        "movie": {"id": 5, "title": "Dune: Part Two", "year": 2024, "tags": [tag_id]},
    }


@pytest.fixture
def configured_download_services(monkeypatch):
    monkeypatch.setattr(settings, "qbittorrent_url", MOCK_QB_URL)
    monkeypatch.setattr(settings, "qbittorrent_username", None)
    monkeypatch.setattr(qbittorrent, "base_url", MOCK_QB_URL)
    monkeypatch.setattr(qbittorrent, "username", None)
    monkeypatch.setattr(qbittorrent, "_sid", None)

    monkeypatch.setattr(radarr, "base_url", MOCK_RADARR_URL)
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", MOCK_SONARR_URL)
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    yield


# ---------------------------------------------------------------------------
# 1. Download telemetry & composite download endpoints
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_download_telemetry_preserves_sonarr_when_radarr_fails(
    configured_download_services, monkeypatch, viewer: User, as_owner: TestClient
):
    async def fail_radarr_queue():
        raise IntegrationError("radarr", "connection refused")

    async def ok_sonarr_queue():
        return [_sonarr_queue_record()]

    async def ok_sonarr_tags(_username: str):
        return {VIEWER_TAG_ID}

    async def ok_torrents(*_args, **_kwargs):
        return [TORRENT_SEVERANCE]

    async def ok_transfer():
        return TRANSFER_DATA

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", ok_sonarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", ok_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", ok_sonarr_tags)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", ok_transfer)

    telemetry = await get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is True
    assert "Radarr" in (telemetry.get("reason") or "")
    assert len(telemetry["downloads"]) == 1
    assert telemetry["downloads"][0]["title"] == "Severance - S02E01"

    # /api/admin/downloads must return HTTP 200 with healthy Sonarr downloads instead of HTTP 502.
    admin_resp = as_owner.get("/api/admin/downloads")
    assert admin_resp.status_code == 200
    admin_data = admin_resp.json()
    assert admin_data["available"] is True
    assert "Radarr" in (admin_data.get("reason") or "")
    assert len(admin_data["downloads"]) == 1
    assert admin_data["downloads"][0]["queue_id"] == 21


def test_status_downloads_preserves_sonarr_when_radarr_fails(
    configured_download_services, monkeypatch, as_viewer: TestClient
):
    async def fail_radarr_queue():
        raise IntegrationError("radarr", "connection refused")

    async def ok_sonarr_queue():
        return [_sonarr_queue_record()]

    async def ok_sonarr_tags(_username: str):
        return {VIEWER_TAG_ID}

    async def ok_torrents(*_args, **_kwargs):
        return [TORRENT_SEVERANCE]

    async def ok_transfer():
        return TRANSFER_DATA

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", ok_sonarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", ok_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", ok_sonarr_tags)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", ok_transfer)

    status_resp = as_viewer.get("/api/status/downloads")
    assert status_resp.status_code == 200
    status_data = status_resp.json()
    assert status_data["available"] is True
    assert "Radarr" in (status_data.get("reason") or "")
    assert len(status_data["downloads"]) == 1


@pytest.mark.asyncio
async def test_download_telemetry_discards_arr_queue_when_tag_lookup_fails(
    configured_download_services, monkeypatch, viewer: User
):
    """Privacy guardrail: if Radarr tag lookup fails, non-admin users must not see Radarr records."""

    async def ok_radarr_queue():
        return [_radarr_queue_record(tag_id=OTHER_TAG_ID)]

    async def fail_radarr_tags(_username: str):
        raise IntegrationError("radarr", "tags endpoint timed out")

    async def ok_sonarr_queue():
        return [_sonarr_queue_record(tag_id=VIEWER_TAG_ID)]

    async def ok_sonarr_tags(_username: str):
        return {VIEWER_TAG_ID}

    async def ok_torrents(*_args, **_kwargs):
        return [TORRENT_DUNE, TORRENT_SEVERANCE]

    async def ok_transfer():
        return TRANSFER_DATA

    monkeypatch.setattr(radarr, "get_queue", ok_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", ok_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", ok_sonarr_tags)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", ok_torrents)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", ok_transfer)

    telemetry = await get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is True
    assert "Radarr" in (telemetry.get("reason") or "")
    titles = [d["title"] for d in telemetry["downloads"]]
    assert titles == ["Severance - S02E01"]


@pytest.mark.asyncio
async def test_download_telemetry_unavailable_only_when_all_configured_services_fail(
    configured_download_services, monkeypatch, viewer: User
):
    async def fail_qb(*_args, **_kwargs):
        raise IntegrationError("qbittorrent", "down")

    async def fail_radarr(*_args, **_kwargs):
        raise IntegrationError("radarr", "down")

    async def fail_sonarr(*_args, **_kwargs):
        raise IntegrationError("sonarr", "down")

    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fail_qb)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fail_qb)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", fail_qb)
    monkeypatch.setattr(radarr, "get_queue", fail_radarr)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_radarr)
    monkeypatch.setattr(sonarr, "get_queue", fail_sonarr)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fail_sonarr)

    telemetry = await get_filtered_download_telemetry(viewer)
    assert telemetry["available"] is False
    assert telemetry["downloads"] == []
    reason = telemetry.get("reason") or ""
    assert "qBittorrent" in reason
    assert "Radarr" in reason
    assert "Sonarr" in reason


def test_admin_overview_keeps_stuck_downloads_from_healthy_sonarr(
    configured_download_services, monkeypatch, as_owner: TestClient
):
    async def fail_radarr(*_args, **_kwargs):
        raise IntegrationError("radarr", "unreachable")

    async def ok_sonarr_queue():
        return [_sonarr_queue_record(stuck=True)]

    async def fail_if_called(*_args, **_kwargs):
        raise AssertionError("admin overview should not call user tags or full torrent list")

    async def ok_torrents_summary(*, filter_status=None, hashes=None):
        assert filter_status is None
        assert hashes is not None and TORRENT_SEVERANCE["hash"].lower() in {h.lower() for h in hashes}
        return [TORRENT_SEVERANCE]

    async def ok_transfer():
        return TRANSFER_DATA

    async def ok_probe():
        return {}

    async def ok_arr_health():
        return {"radarr": [], "sonarr": [], "degraded": {}}

    monkeypatch.setattr(radarr, "get_queue", fail_radarr)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_if_called)
    monkeypatch.setattr(sonarr, "get_queue", ok_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fail_if_called)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fail_if_called)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", ok_torrents_summary)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", ok_transfer)
    monkeypatch.setattr("app.routers.admin._probe_integrations", ok_probe)
    monkeypatch.setattr("app.routers.admin.get_arr_health_summary", ok_arr_health)

    resp = as_owner.get("/api/admin/overview")
    assert resp.status_code == 200
    data = resp.json()
    assert data["stuck_downloads"] == 1
    assert "radarr" in data["degraded"]


# ---------------------------------------------------------------------------
# 2. Availability index isolation, no caching of failures, and /api/requests/me
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_availability_index_retains_radarr_when_sonarr_fails_and_retries_sonarr(
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", MOCK_RADARR_URL)
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", MOCK_SONARR_URL)
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    radarr_calls = 0
    sonarr_calls = 0
    sonarr_should_fail = True

    async def fake_movies():
        nonlocal radarr_calls
        radarr_calls += 1
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "hasFile": True,
                "monitored": True,
                "tmdbId": 693134,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/dune.jpg"}],
            }
        ]

    async def fake_series():
        nonlocal sonarr_calls
        sonarr_calls += 1
        if sonarr_should_fail:
            raise IntegrationError("sonarr", "503 Service Unavailable")
        return [
            {
                "title": "Severance",
                "year": 2022,
                "monitored": True,
                "tvdbId": 371980,
                "statistics": {"episodeFileCount": 9},
                "images": [{"coverType": "poster", "remoteUrl": "https://img/sev.jpg"}],
            }
        ]

    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    build_availability_index.cache_clear()

    # First call: Sonarr fails, Radarr movies are preserved.
    idx1 = await build_availability_index()
    assert idx1.has("Dune: Part Two", 2024, "movie") is True
    assert idx1.get_monitored("Dune: Part Two", 2024, "movie") is True
    meta = idx1.get_metadata("Dune: Part Two", 2024, "movie")
    assert meta["tmdb_id"] == 693134
    assert meta["poster"] == "https://img/dune.jpg"
    assert idx1.has("Severance", 2022, "show") is False
    assert sonarr_calls == 1

    # Second call: degraded result was NOT cached, so Sonarr is retried and succeeds.
    sonarr_should_fail = False
    idx2 = await build_availability_index()
    assert idx2.has("Dune: Part Two", 2024, "movie") is True
    assert idx2.has("Severance", 2022, "show") is True
    assert sonarr_calls == 2

    # Third call: healthy composite index IS cached now.
    idx3 = await build_availability_index()
    assert idx3 is idx2
    assert sonarr_calls == 2

    # cache_clear() invalidates the cached composite index.
    build_availability_index.cache_clear()
    await build_availability_index()
    assert sonarr_calls == 3


def test_requests_me_preserves_radarr_metadata_and_limits_plex_fallback_when_sonarr_fails(
    monkeypatch, as_viewer: TestClient, db: Session, viewer: User
):
    monkeypatch.setattr(radarr, "base_url", MOCK_RADARR_URL)
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", MOCK_SONARR_URL)
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(plex, "base_url", "http://plex-iso:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune: Part Two",
            media_type="movie",
            result="submitted",
        )
    )
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Severance",
            media_type="show",
            result="submitted",
        )
    )
    db.commit()

    async def ok_movies():
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "hasFile": True,
                "monitored": True,
                "tmdbId": 693134,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/dune.jpg"}],
            }
        ]

    async def fail_sonarr(*_args, **_kwargs):
        raise IntegrationError("sonarr", "unreachable")

    async def ok_empty_list(*_args, **_kwargs):
        return []

    async def ok_empty_set(*_args, **_kwargs):
        return set()

    plex_queries: list[str] = []

    async def fake_plex_search(query: str, limit: int = 5):
        plex_queries.append(query)
        return []

    monkeypatch.setattr(radarr, "get_library_movies", ok_movies)
    monkeypatch.setattr(radarr, "get_queue", ok_empty_list)
    monkeypatch.setattr(radarr, "get_user_tag_ids", ok_empty_set)
    monkeypatch.setattr(sonarr, "get_library_series", fail_sonarr)
    monkeypatch.setattr(sonarr, "get_queue", fail_sonarr)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fail_sonarr)
    monkeypatch.setattr(plex, "search", fake_plex_search)
    build_availability_index.cache_clear()

    resp = as_viewer.get("/api/requests/me")
    assert resp.status_code == 200
    rows = {r["title"]: r for r in resp.json()["requests"]}

    dune = rows["Dune: Part Two"]
    assert dune["in_library"] is True
    assert dune["monitored"] is True
    assert dune["poster"] == "https://img/dune.jpg"
    assert dune["status"] == "completed"

    # Plex fallback must only have been queried for the uncovered show, not for Dune.
    assert "Severance" in plex_queries
    assert "Dune: Part Two" not in plex_queries


# ---------------------------------------------------------------------------
# 3. POST /api/admin/downloads/remediate
# ---------------------------------------------------------------------------


def test_remediate_succeeds_on_sonarr_when_radarr_fails(
    configured_download_services, monkeypatch, as_owner: TestClient
):
    async def fail_radarr_queue():
        raise IntegrationError("radarr", "timeout")

    async def ok_sonarr_queue():
        return [_sonarr_queue_record(record_id=21)]

    async def ok_blocklist(queue_id: int, item_id=None, episode_ids=None):
        return {"ok": True, "queue_id": queue_id, "item_id": item_id, "episode_ids": episode_ids}

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", ok_sonarr_queue)
    monkeypatch.setattr(sonarr, "blocklist_and_research", ok_blocklist)

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "blocklist_and_research", "title": "Severance"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["service"] == "sonarr"
    assert body["queue_ids"] == [21]


def test_remediate_returns_502_when_qbittorrent_find_download_fails(
    configured_download_services, monkeypatch, as_owner: TestClient
):
    async def fail_find(_title: str):
        raise IntegrationError("qbittorrent", "connection refused")

    monkeypatch.setattr(qbittorrent, "find_download", fail_find)

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "resume_torrent", "title": "Severance"},
    )
    assert resp.status_code == 502
    assert "qbittorrent" in resp.json()["detail"].lower()


def test_remediate_returns_502_when_all_queried_arr_queues_fail(
    configured_download_services, monkeypatch, as_owner: TestClient
):
    async def fail_radarr_queue():
        raise IntegrationError("radarr", "down")

    async def fail_sonarr_queue():
        raise IntegrationError("sonarr", "down")

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fail_sonarr_queue)

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "blocklist_and_research", "title": "Severance"},
    )
    assert resp.status_code == 502
    detail = resp.json()["detail"].lower()
    assert "radarr" in detail
    assert "sonarr" in detail


# ---------------------------------------------------------------------------
# 4. POST /api/auth/claim & Plex/Tautulli outage handling
# ---------------------------------------------------------------------------


def _set_pin_cookie(client: TestClient) -> None:
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(123, "CODE"))


def test_auth_claim_returns_502_when_plex_get_account_fails(client: TestClient, monkeypatch):
    _set_pin_cookie(client)

    async def ok_check_pin(_pin_id: int, _code: str):
        return "valid-plex-token"

    async def fail_get_account(_token: str):
        raise IntegrationError("plex.tv", "HTTP 503")

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", fail_get_account)

    resp = client.post("/api/auth/claim")
    assert resp.status_code == 502
    assert "plex.tv" in resp.json()["detail"].lower()


def test_auth_claim_returns_502_when_both_auth_backends_fail(client: TestClient, monkeypatch):
    _set_pin_cookie(client)
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-abc")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-iso:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    async def ok_check_pin(_pin_id: int, _code: str):
        return "valid-plex-token"

    async def ok_get_account(_token: str):
        return {
            "plex_user_id": "2002",
            "plex_uuid": "uuid-2002",
            "username": "alice",
            "email": "alice@example.com",
            "avatar_url": None,
        }

    async def fail_tautulli(_plex_user_id: str):
        raise IntegrationError("tautulli", "timeout")

    async def fail_resources(_token: str):
        raise IntegrationError("plex.tv", "timeout")

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", ok_get_account)
    monkeypatch.setattr(tautulli, "find_user", fail_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", fail_resources)

    resp = client.post("/api/auth/claim")
    assert resp.status_code == 502
    detail = resp.json()["detail"].lower()
    assert "tautulli" in detail
    assert "plex.tv" in detail


def test_auth_claim_returns_403_when_healthy_backend_denies_access(client: TestClient, monkeypatch):
    _set_pin_cookie(client)
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-abc")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-iso:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    async def ok_check_pin(_pin_id: int, _code: str):
        return "valid-plex-token"

    async def ok_get_account(_token: str):
        return {
            "plex_user_id": "9999",
            "plex_uuid": "uuid-9999",
            "username": "stranger",
            "email": "stranger@example.com",
            "avatar_url": None,
        }

    async def fail_tautulli(_plex_user_id: str):
        raise IntegrationError("tautulli", "timeout")

    async def ok_resources_without_server(_token: str):
        return [{"clientIdentifier": "other-server"}]

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", ok_get_account)
    monkeypatch.setattr(tautulli, "find_user", fail_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", ok_resources_without_server)

    resp = client.post("/api/auth/claim")
    assert resp.status_code == 403


# ---------------------------------------------------------------------------
# 5. Global IntegrationError exception handler in app.main
# ---------------------------------------------------------------------------


def test_global_integration_error_handler_returns_502_json(client: TestClient):
    from fastapi.routing import APIRoute

    route_path = "/api/_test-unhandled-integration-error"

    async def failing_route():
        raise IntegrationError("radarr", "upstream boom")

    route = APIRoute(route_path, failing_route, methods=["GET"])
    app.router.routes.insert(0, route)
    try:
        resp = client.get(route_path)
        assert resp.status_code == 502
        body = resp.json()
        assert "radarr" in body["detail"].lower()
        # Raw upstream text stays in the logs; clients get the public message (#27).
        assert "upstream boom" not in body["detail"].lower()
    finally:
        app.router.routes[:] = [r for r in app.router.routes if r is not route]
