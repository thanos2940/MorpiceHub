"""End-to-end tests for integration maintenance state across backend error handling,
watchdog loops, composite routers, and download telemetry.
"""

from __future__ import annotations

import asyncio
import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app import push, subtitles
from app.integrations import onboarding
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.discord import discord
from app.integrations.downloads import (
    get_admin_stuck_downloads_summary,
    get_filtered_download_telemetry,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubMaintenanceError, omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, ReadyWatch, RequestAudit, Role, SubtitleRequest, User, utcnow
from app.routers.status import get_arr_health_summary
from app.watchdog import (
    WatchdogState,
    _check_leaving_soon_notifications,
    _check_pending_approvals_notifications,
    _check_stuck_downloads_notifications,
    _probe_services,
    check_quality_coach_once,
    ensure_arr_searchable_tags_once,
    sync_plex_qbit_throttle,
    sync_qbit_vpn_interface,
    watchdog_check_once,
)


ALL_EIGHT_INTEGRATIONS = (
    ("plex", plex),
    ("tautulli", tautulli),
    ("radarr", radarr),
    ("sonarr", sonarr),
    ("pulsarr", pulsarr),
    ("qbittorrent", qbittorrent),
    ("omnisub", omnisub),
    ("maintainerr", maintainerr),
)


def _warnings_only(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


# ---------------------------------------------------------------------------
# 1. ServiceMaintenanceError public_message & HTTP 503 error mapping
# ---------------------------------------------------------------------------


def test_service_maintenance_error_public_message_formats_maintenance_mode():
    err = ServiceMaintenanceError("radarr")
    assert err.status_code == 503
    assert err.public_message == "[radarr] in maintenance mode"
    assert "HTTP 503" not in err.public_message

    omni = OmnisubMaintenanceError()
    assert omni.status_code == 503
    assert omni.code == "maintenance"
    assert omni.public_message == "[omnisub] in maintenance mode"
    assert "HTTP 503" not in omni.public_message

    # Genuine HTTP 503 IntegrationError still formats as HTTP 503.
    genuine = IntegrationError("radarr", "HTTP 503: upstream down", status_code=503)
    assert genuine.public_message == "[radarr] HTTP 503"


@pytest.mark.asyncio
async def test_global_integration_error_handler_returns_503_without_warning_for_maintenance(
    caplog,
):
    import json
    from starlette.requests import Request
    from app.main import integration_error_handler

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/test-maintenance",
        "headers": [],
        "query_string": b"",
        "server": ("testserver", 80),
        "scheme": "http",
    }
    req = Request(scope)

    with caplog.at_level(logging.INFO, logger="app.main"):
        r_maint = await integration_error_handler(req, ServiceMaintenanceError("radarr"))
    assert r_maint.status_code == 503
    body_maint = json.loads(r_maint.body.decode())
    assert "maintenance mode" in body_maint["detail"].lower()
    assert "[radarr] in maintenance mode" in body_maint["detail"]
    assert _warnings_only(caplog.records) == []

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.main"):
        r_err = await integration_error_handler(
            req,
            IntegrationError("radarr", "HTTP 502: bad gateway", status_code=502),
        )
    assert r_err.status_code == 502
    body_err = json.loads(r_err.body.decode())
    assert "[radarr] HTTP 502" in body_err["detail"]
    assert len(_warnings_only(caplog.records)) == 1


def test_subtitles_endpoints_return_503_with_localized_message_and_no_warning(
    as_viewer: TestClient,
    db,
    viewer: User,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")
    set_service_maintenance("omnisub", True)

    payload = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    }

    with caplog.at_level(logging.WARNING, logger="app.routers.subtitles"):
        r_lookup = as_viewer.post("/api/subtitles/lookup", json=payload)
        assert r_lookup.status_code == 503
        detail = r_lookup.json()["detail"]
        assert detail["code"] == "maintenance"
        assert "συντήρηση" in detail["message"].lower()

        # Also verify English localization.
        viewer.locale = "en"
        db.add(viewer)
        db.commit()

        r_req = as_viewer.post("/api/subtitles/request", json=payload)
        assert r_req.status_code == 503
        req_detail = r_req.json()["detail"]
        assert req_detail["code"] == "maintenance"
        assert "maintenance" in req_detail["message"].lower()

        row = SubtitleRequest(
            user_id=viewer.id or 1,
            omnisub_id="omni-123",
            media_type="movie",
            title="Arrival",
            year=2016,
            tmdb_id=329865,
            status="queued",
            episodes_json="[]",
        )
        db.add(row)
        db.commit()
        db.refresh(row)

        r_cancel = as_viewer.post(f"/api/subtitles/{row.id}/cancel")
        assert r_cancel.status_code == 503
        assert r_cancel.json()["detail"]["code"] == "maintenance"

    assert _warnings_only(caplog.records) == []


# ---------------------------------------------------------------------------
# 2. Watchdog strike suppression & periodic task guards
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_watchdog_suppresses_alerts_across_three_ticks_for_all_eight_integrations(
    monkeypatch,
):
    monkeypatch.setattr(discord, "webhook_url", "https://discord.test/webhook")
    sent_alerts: list[tuple[str, str]] = []

    async def fake_alert(*, title: str, description: str, fields=None, severity="problem"):
        sent_alerts.append((severity, title))

    monkeypatch.setattr(discord, "send_watchdog_alert", fake_alert)
    monkeypatch.setattr("app.watchdog._LOCAL_HTTP_SERVICES", ())

    for name, client in ALL_EIGHT_INTEGRATIONS:
        monkeypatch.setattr(client, "base_url", f"http://{name}.test:9999")
        if hasattr(client, "api_key"):
            monkeypatch.setattr(client, "api_key", f"{name}-key")
        if hasattr(client, "token"):
            monkeypatch.setattr(client, "token", f"{name}-token")
        set_service_maintenance(name, True)

    state = WatchdogState()
    for tick in range(3):
        result = await watchdog_check_once(
            state,
            service_prober=_probe_services,
            disk_reader=lambda _p: None,
            now=1000.0 + tick * 300.0,
        )
        assert result["newly_down"] == []
        assert result["recovered"] == []

    assert sent_alerts == []
    assert state.alerted_down == set()


@pytest.mark.asyncio
async def test_watchdog_enabling_maintenance_resets_strikes_without_false_recovery_alert(
    monkeypatch,
):
    monkeypatch.setattr(discord, "webhook_url", "https://discord.test/webhook")
    sent_alerts: list[tuple[str, str]] = []

    async def fake_alert(*, title: str, description: str, fields=None, severity="problem"):
        sent_alerts.append((severity, title))

    monkeypatch.setattr(discord, "send_watchdog_alert", fake_alert)

    state = WatchdogState()
    svc_status = {"radarr": False, "sonarr": False}

    async def prober():
        return dict(svc_status)

    # 2 consecutive genuine failures -> both alert down.
    await watchdog_check_once(state, service_prober=prober, disk_reader=lambda _p: None, now=100.0)
    r2 = await watchdog_check_once(state, service_prober=prober, disk_reader=lambda _p: None, now=200.0)
    assert set(r2["newly_down"]) == {"radarr", "sonarr"}
    assert len(sent_alerts) == 1
    assert sent_alerts[0][0] == "problem"

    # Admin enables maintenance on radarr only; sonarr remains genuinely down.
    set_service_maintenance("radarr", True)
    r3 = await watchdog_check_once(state, service_prober=prober, disk_reader=lambda _p: None, now=300.0)
    assert r3["newly_down"] == []
    assert r3["recovered"] == []
    assert state.failures["radarr"] == 0
    assert "radarr" not in state.alerted_down
    assert "sonarr" in state.alerted_down
    # Still only the original outage alert — no false recovery alert for radarr.
    assert len(sent_alerts) == 1


@pytest.mark.asyncio
async def test_watchdog_periodic_tasks_skip_paused_services_with_zero_warnings(
    monkeypatch,
    caplog,
):
    for name, client in ALL_EIGHT_INTEGRATIONS:
        monkeypatch.setattr(client, "base_url", f"http://{name}.test:9999")
        if hasattr(client, "api_key"):
            monkeypatch.setattr(client, "api_key", f"{name}-key")
        if hasattr(client, "token"):
            monkeypatch.setattr(client, "token", f"{name}-token")
        set_service_maintenance(name, True)

    # Ensure if any client method were erroneously invoked it would fail loudly.
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(maintainerr, "get_leaving_soon", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(plex, "get_remote_session_count", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(tautulli, "get_activity", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(qbittorrent, "get_preferences", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(radarr, "ensure_library_searchable_tags", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(sonarr, "ensure_library_searchable_tags", AsyncMock(side_effect=AssertionError("should not call")))
    monkeypatch.setattr(push, "notify_admins", AsyncMock(return_value=0))

    state = WatchdogState()
    with caplog.at_level(logging.WARNING, logger="app.watchdog"):
        assert await _check_stuck_downloads_notifications(state) == 0
        assert await _check_pending_approvals_notifications(state) == 0
        assert await _check_leaving_soon_notifications(state) == 0
        assert (await sync_plex_qbit_throttle(state))["skipped"] is True
        assert (await sync_qbit_vpn_interface())["skipped"] is True
        assert await ensure_arr_searchable_tags_once() == {"radarr": 0, "sonarr": 0}
        assert await check_quality_coach_once() == 0

    assert _warnings_only(caplog.records) == []


# ---------------------------------------------------------------------------
# 3. Composite routers & download telemetry filtering
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_arr_health_summary_skips_paused_and_still_reports_genuine_outage(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    set_service_maintenance("radarr", True)
    monkeypatch.setattr(
        sonarr,
        "get_health",
        AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 502: bad gateway", status_code=502)),
    )

    with caplog.at_level(logging.WARNING, logger="app.routers.status"):
        summary = await get_arr_health_summary()

    assert "radarr" not in summary["degraded"]
    assert "sonarr" in summary["degraded"]
    assert summary["status"]["radarr"] == "maintenance"
    assert summary["status"]["sonarr"] == "error"
    warning_msgs = [r.message for r in _warnings_only(caplog.records)]
    assert all("radarr" not in m.lower() for m in warning_msgs)
    assert any("sonarr" in m.lower() for m in warning_msgs)


@pytest.mark.asyncio
async def test_arr_health_summary_race_maintenance_error_reports_maintenance(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    monkeypatch.setattr(
        radarr,
        "get_health",
        AsyncMock(side_effect=ServiceMaintenanceError("radarr")),
    )
    monkeypatch.setattr(sonarr, "get_health", AsyncMock(return_value=[]))

    with caplog.at_level(logging.WARNING, logger="app.routers.status"):
        summary = await get_arr_health_summary()

    assert summary["degraded"] == {}
    assert summary["status"]["radarr"] == "maintenance"
    assert summary["status"]["sonarr"] == "healthy"
    assert _warnings_only(caplog.records) == []


def test_admin_overview_excludes_paused_services_from_degraded_and_logs(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    for svc in ("pulsarr", "tautulli", "radarr", "qbittorrent"):
        set_service_maintenance(svc, True)

    with caplog.at_level(logging.WARNING):
        resp = as_owner.get("/api/admin/overview")

    assert resp.status_code == 200
    data = resp.json()
    assert data["degraded"] == {}
    assert data["services"]["radarr"]["maintenance"] is True
    assert data["services"]["radarr"]["reachable"] is False
    assert _warnings_only(caplog.records) == []


def test_status_endpoints_report_maintenance_without_warnings(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    set_service_maintenance("tautulli", True)
    set_service_maintenance("radarr", True)
    set_service_maintenance("qbittorrent", True)

    with caplog.at_level(logging.WARNING):
        r_status = as_owner.get("/api/status")
        r_dl = as_owner.get("/api/status/downloads")

    assert r_status.status_code == 200
    st = r_status.json()
    assert st["available"] is False
    assert st["maintenance"] is True
    assert st["telemetry_state"] == "maintenance"
    assert st["arr_health"]["status"]["radarr"] == "maintenance"
    assert "maintenance" in st["reason"].lower()
    assert "not responding" not in st["reason"].lower()

    assert r_dl.status_code == 200
    dl = r_dl.json()
    assert dl["available"] is False
    assert dl["maintenance"] is True
    assert "maintenance" in dl["reason"].lower()
    assert "not responding" not in dl["reason"].lower()
    assert dl.get("degraded", {}) == {}
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_download_telemetry_partial_maintenance_keeps_paused_out_of_degraded(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    set_service_maintenance("radarr", True)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"}))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    admin_user = User(
        id=1,
        plex_uuid="u-1",
        plex_user_id="1",
        username="owner",
        role=Role.ADMIN,
    )

    with caplog.at_level(logging.WARNING, logger="app.integrations.downloads"):
        res = await get_filtered_download_telemetry(admin_user)

    assert res["available"] is True
    assert res.get("degraded", {}) == {}
    assert "Radarr is in maintenance mode" in (res.get("reason") or "")
    assert "not responding" not in (res.get("reason") or "").lower()
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_download_telemetry_keeps_active_arr_items_visible_when_qbittorrent_paused(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    set_service_maintenance("qbittorrent", True)
    qb_summary_mock = AsyncMock(side_effect=AssertionError("should not call paused qBittorrent"))
    monkeypatch.setattr(qbittorrent, "get_transfer_info", qb_summary_mock)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", qb_summary_mock)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", qb_summary_mock)

    radarr_record = {
        "id": 101,
        "downloadId": "abc123",
        "title": "Dune.Part.Two.2024.1080p",
        "status": "downloading",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 400,
        "movie": {"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134, "tags": []},
    }
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[radarr_record]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    admin_user = User(
        id=1,
        plex_uuid="u-1",
        plex_user_id="1",
        username="owner",
        role=Role.ADMIN,
    )

    with caplog.at_level(logging.WARNING, logger="app.integrations.downloads"):
        res = await get_filtered_download_telemetry(admin_user)

    assert res["available"] is True
    assert res.get("degraded", {}) == {}
    assert len(res["downloads"]) == 1
    assert res["downloads"][0]["title"] == "Dune: Part Two (2024)"
    assert "qBittorrent is in maintenance mode" in (res.get("reason") or "")
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_download_telemetry_late_qbittorrent_maintenance_error_keeps_active_items(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(return_value={"connection_status": "connected"}),
    )
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(side_effect=ServiceMaintenanceError("qbittorrent")),
    )
    radarr_record = {
        "id": 102,
        "downloadId": "def456",
        "title": "Arrival.2016.1080p",
        "status": "downloading",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 250,
        "movie": {"title": "Arrival", "year": 2016, "tmdbId": 329865, "tags": []},
    }
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[radarr_record]))
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    admin_user = User(
        id=1,
        plex_uuid="u-1",
        plex_user_id="1",
        username="owner",
        role=Role.ADMIN,
    )

    with caplog.at_level(logging.WARNING, logger="app.integrations.downloads"):
        res = await get_filtered_download_telemetry(admin_user)

    assert res["available"] is True
    assert res.get("degraded", {}) == {}
    assert len(res["downloads"]) == 1
    assert res["downloads"][0]["title"] == "Arrival (2016)"
    assert _warnings_only(caplog.records) == []


def test_admin_overview_partial_download_maintenance_returns_empty_degraded_and_no_warnings(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    # Partial maintenance: qBittorrent and Radarr paused, Sonarr active.
    set_service_maintenance("qbittorrent", True)
    set_service_maintenance("radarr", True)

    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(sonarr, "get_health", AsyncMock(return_value=[]))
    probe_mock = AsyncMock(
        return_value={
            "qbittorrent": {"configured": True, "reachable": False, "maintenance": True},
            "radarr": {"configured": True, "reachable": False, "maintenance": True},
            "sonarr": {"configured": True, "reachable": True, "maintenance": False},
        }
    )
    monkeypatch.setattr("app.routers.status._probe_integrations", probe_mock)
    monkeypatch.setattr("app.routers.admin._probe_integrations", probe_mock)

    with caplog.at_level(logging.WARNING):
        resp = as_owner.get("/api/admin/overview")

    assert resp.status_code == 200
    data = resp.json()
    assert data["degraded"] == {}
    assert data["arr_health"]["status"]["radarr"] == "maintenance"
    assert data["arr_health"]["status"]["sonarr"] == "healthy"
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_stuck_downloads_summary_handles_maintenance_race_without_degraded_or_warnings(
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=ServiceMaintenanceError("qbittorrent")),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=ServiceMaintenanceError("radarr")),
    )
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    with caplog.at_level(logging.WARNING, logger="app.integrations.downloads"):
        summary = await get_admin_stuck_downloads_summary()

    assert summary == {"stuck_count": 0, "needs_owner_count": 0, "degraded": {}}
    assert _warnings_only(caplog.records) == []


def test_admin_quotas_short_circuits_when_pulsarr_paused(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    set_service_maintenance("pulsarr", True)

    fail_mock = AsyncMock(side_effect=AssertionError("should not call paused Pulsarr"))
    monkeypatch.setattr(pulsarr, "list_users", fail_mock)
    monkeypatch.setattr(pulsarr, "get_bulk_quota_status", fail_mock)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", fail_mock)

    with caplog.at_level(logging.WARNING, logger="app.services.admin_ops"):
        resp = as_owner.get("/api/admin/quotas")

    assert resp.status_code == 200
    data = resp.json()
    assert data["configured"] is True
    assert data["maintenance"] is True
    assert data["degraded"] == {}
    assert len(data["users"]) >= 1
    assert all(u["quota"] is None for u in data["users"])
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_subtitles_and_push_watchers_skip_paused_omnisub(
    db,
    viewer: User,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")
    set_service_maintenance("omnisub", True)

    get_req_mock = AsyncMock(side_effect=AssertionError("should not call paused Omnisub"))
    monkeypatch.setattr(omnisub, "get_request", get_req_mock)
    monkeypatch.setattr(omnisub, "lookup", get_req_mock)

    sub_row = SubtitleRequest(
        user_id=viewer.id or 1,
        omnisub_id="omni-paused-1",
        media_type="movie",
        title="Arrival",
        year=2016,
        tmdb_id=329865,
        status="queued",
        episodes_json="[]",
    )
    db.add(sub_row)
    db.commit()
    db.refresh(sub_row)

    with caplog.at_level(logging.INFO, logger="app.subtitles"):
        assert await subtitles.poll_once() == 0
        refreshed = await subtitles.refresh_many(db, [sub_row])
        assert refreshed == [sub_row]
    assert get_req_mock.await_count == 0
    assert caplog.records == []

    # Ready watcher should also make zero Omnisub calls when Omnisub is paused.
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(
        "app.routers.requests.build_availability_index",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(
        "app.routers.requests.is_media_available_on_server",
        AsyncMock(return_value=True),
    )
    monkeypatch.setattr(push, "notify_user", AsyncMock(return_value=1))
    has_subs_mock = AsyncMock(side_effect=AssertionError("should not check Omnisub when paused"))
    monkeypatch.setattr(push, "_has_greek_subtitles", has_subs_mock)

    sub = PushSubscription(
        user_id=viewer.id or 1,
        endpoint="https://push.test/sub-1",
        p256dh="p256dh-key",
        auth="auth-secret",
    )
    db.add(sub)
    audit = RequestAudit(
        user_id=viewer.id or 1,
        username=viewer.username,
        media_type="movie",
        title="Arrival",
        tmdb_id=329865,
        result="completed",
        created_at=utcnow(),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)
    watch = ReadyWatch(
        audit_id=audit.id or 1,
        state="waiting",
    )
    db.add(watch)
    db.commit()

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.push"):
        sent = await push.check_ready_once()
    assert sent == 1
    assert has_subs_mock.await_count == 0
    assert all("subtitle check failed" not in r.message.lower() for r in caplog.records)


def test_admin_endpoints_return_503_service_in_maintenance_without_warnings(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    set_service_maintenance("pulsarr", True)
    set_service_maintenance("tautulli", True)
    monkeypatch.setattr(
        onboarding,
        "get_plex_libraries",
        AsyncMock(side_effect=ServiceMaintenanceError("plex")),
    )

    with caplog.at_level(logging.WARNING, logger="app.routers.admin"):
        r_spec = as_owner.get("/api/admin/pulsarr/spec")
        r_libs = as_owner.get("/api/admin/plex/libraries")
        r_approve = as_owner.post("/api/admin/approvals/req-1/approve", json={})
        r_reject = as_owner.post("/api/admin/approvals/req-1/reject", json={})

    for resp in (r_spec, r_approve, r_reject):
        assert resp.status_code == 503
        body = resp.json()
        assert body["error_code"] == "service_in_maintenance"

    assert r_libs.status_code == 200
    libs_body = r_libs.json()
    assert libs_body["libraries"] == []
    assert isinstance(libs_body["email_configured"], bool)
    assert libs_body["libraries_error"]["error_code"] == "service_in_maintenance"

    assert _warnings_only(caplog.records) == []

    # Genuine upstream IntegrationError still maps to HTTP 502 with warning logs.
    set_service_maintenance("pulsarr", False)
    monkeypatch.setattr(
        pulsarr,
        "approve_request",
        AsyncMock(side_effect=IntegrationError("pulsarr", "HTTP 502: bad gateway", status_code=502)),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.admin"):
        r_bad = as_owner.post("/api/admin/approvals/req-2/approve", json={})
    assert r_bad.status_code == 502
    assert r_bad.json()["error_code"] == "approval_action_failed"
    assert len(_warnings_only(caplog.records)) == 1


@pytest.mark.asyncio
async def test_live_sessions_returns_maintenance_state_for_paused_tautulli(
    as_owner: TestClient,
    owner: User,
    monkeypatch,
    caplog,
):
    from app.agent import handlers
    from app.services import admin_ops

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    set_service_maintenance("tautulli", True)

    fail_mock = AsyncMock(side_effect=AssertionError("should not call paused Tautulli"))
    monkeypatch.setattr(tautulli, "get_activity", fail_mock)
    monkeypatch.setattr(tautulli, "get_server_load", fail_mock)

    with caplog.at_level(logging.WARNING):
        res = await admin_ops.get_live_sessions()
        resp = as_owner.get("/api/admin/sessions")
        ctx = handlers.ToolContext(user=owner)
        agent_res = await handlers.admin_get_live_sessions(ctx)

    expected = {
        "available": False,
        "maintenance": True,
        "sessions": [],
        "server_load": None,
    }
    assert res == expected
    assert resp.status_code == 200
    assert resp.json() == expected
    assert agent_res["maintenance"] is True
    assert agent_res["retryable"] is True
    assert agent_res["note"] == handlers.MAINTENANCE_MODEL_NOTE
    assert "maintenance" in agent_res["error"].lower() or "συντήρηση" in agent_res["error"].lower()
    assert "_widgets" not in agent_res
    assert _warnings_only(caplog.records) == []

    # Race condition: Tautulli enters maintenance mid-flight and raises ServiceMaintenanceError.
    set_service_maintenance("tautulli", False)
    monkeypatch.setattr(
        tautulli,
        "get_activity",
        AsyncMock(side_effect=ServiceMaintenanceError("tautulli")),
    )
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(return_value={}))
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        race_resp = as_owner.get("/api/admin/sessions")
    assert race_resp.status_code == 200
    assert race_resp.json() == expected
    assert _warnings_only(caplog.records) == []

    # Genuine upstream IntegrationError still returns HTTP 502 with sessions_load_failed.
    monkeypatch.setattr(
        tautulli,
        "get_activity",
        AsyncMock(side_effect=IntegrationError("tautulli", "HTTP 502: bad gateway", status_code=502)),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.admin"):
        err_resp = as_owner.get("/api/admin/sessions")
    assert err_resp.status_code == 502
    assert err_resp.json()["error_code"] == "sessions_load_failed"
    assert len(_warnings_only(caplog.records)) == 1


@pytest.mark.asyncio
async def test_pulsarr_approvals_returns_maintenance_state_for_paused_pulsarr(
    as_owner: TestClient,
    owner: User,
    monkeypatch,
    caplog,
):
    from app.agent import handlers
    from app.services import admin_ops

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    set_service_maintenance("pulsarr", True)

    fail_mock = AsyncMock(side_effect=AssertionError("should not call paused Pulsarr"))
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", fail_mock)
    monkeypatch.setattr(pulsarr, "get_approval_requests", fail_mock)
    monkeypatch.setattr(pulsarr, "get_approval_stats", fail_mock)

    with caplog.at_level(logging.WARNING):
        res = await admin_ops.get_pulsarr_approvals(include_stats=True)
        resp = as_owner.get("/api/admin/approvals")
        ctx = handlers.ToolContext(user=owner)
        agent_res = await handlers.admin_get_pulsarr_approvals(ctx)

    expected = {
        "configured": True,
        "maintenance": True,
        "approvals": [],
        "stats": {},
    }
    assert res == expected
    assert resp.status_code == 200
    assert resp.json() == expected
    assert agent_res["maintenance"] is True
    assert agent_res["retryable"] is True
    assert agent_res["note"] == handlers.MAINTENANCE_MODEL_NOTE
    assert "maintenance" in agent_res["error"].lower() or "συντήρηση" in agent_res["error"].lower()
    assert "_widgets" not in agent_res
    assert _warnings_only(caplog.records) == []

    # Race condition: Pulsarr enters maintenance mid-flight and raises ServiceMaintenanceError.
    set_service_maintenance("pulsarr", False)
    monkeypatch.setattr(
        pulsarr,
        "get_all_pending_approvals",
        AsyncMock(side_effect=ServiceMaintenanceError("pulsarr")),
    )
    monkeypatch.setattr(pulsarr, "get_approval_stats", AsyncMock(return_value={}))
    caplog.clear()
    with caplog.at_level(logging.WARNING):
        race_resp = as_owner.get("/api/admin/approvals")
    assert race_resp.status_code == 200
    assert race_resp.json() == expected
    assert _warnings_only(caplog.records) == []

    # Genuine upstream IntegrationError still returns HTTP 502 with approvals_load_failed.
    monkeypatch.setattr(
        pulsarr,
        "get_all_pending_approvals",
        AsyncMock(side_effect=IntegrationError("pulsarr", "HTTP 502: bad gateway", status_code=502)),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.routers.admin"):
        err_resp = as_owner.get("/api/admin/approvals")
    assert err_resp.status_code == 502
    assert err_resp.json()["error_code"] == "approvals_load_failed"
    assert len(_warnings_only(caplog.records)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("service_fn_name", "endpoint_path", "upstream_methods"),
    [
        (
            "get_pulsarr_approvals",
            "/api/admin/approvals",
            ("get_all_pending_approvals", "get_approval_stats"),
        ),
        (
            "get_quotas",
            "/api/admin/quotas",
            ("list_users", "get_bulk_quota_status", "get_pending_held_count"),
        ),
    ],
)
async def test_pulsarr_read_endpoints_maintenance_contract(
    as_owner: TestClient,
    monkeypatch,
    caplog,
    service_fn_name: str,
    endpoint_path: str,
    upstream_methods: tuple[str, ...],
):
    from app.services import admin_ops

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    service_fn = getattr(admin_ops, service_fn_name)

    # 1. Pre-check maintenance short-circuits with zero upstream calls and zero warnings.
    set_service_maintenance("pulsarr", True)
    fail_mock = AsyncMock(side_effect=AssertionError("should not call paused Pulsarr"))
    for method in upstream_methods:
        monkeypatch.setattr(pulsarr, method, fail_mock)

    caplog.clear()
    with caplog.at_level(logging.WARNING):
        service_res = await service_fn()
        http_resp = as_owner.get(endpoint_path)

    assert service_res["configured"] is True
    assert service_res["maintenance"] is True
    assert http_resp.status_code == 200
    body = http_resp.json()
    assert body["configured"] is True
    assert body["maintenance"] is True
    assert _warnings_only(caplog.records) == []

    # 2. Mid-flight ServiceMaintenanceError produces the same HTTP 200 maintenance payload.
    set_service_maintenance("pulsarr", False)
    maint_mock = AsyncMock(side_effect=ServiceMaintenanceError("pulsarr"))
    for method in upstream_methods:
        monkeypatch.setattr(pulsarr, method, maint_mock)

    caplog.clear()
    with caplog.at_level(logging.WARNING):
        race_service_res = await service_fn()
        race_http_resp = as_owner.get(endpoint_path)

    assert race_service_res["configured"] is True
    assert race_service_res["maintenance"] is True
    assert race_http_resp.status_code == 200
    race_body = race_http_resp.json()
    assert race_body["configured"] is True
    assert race_body["maintenance"] is True
    assert _warnings_only(caplog.records) == []


@pytest.mark.asyncio
async def test_get_server_health_skips_composite_downloads_degraded_when_in_maintenance(
    db,
    monkeypatch,
):
    from app.integrations import downloads as downloads_mod
    from app.services import admin_ops

    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    probe_mock = AsyncMock(
        return_value={
            "qbittorrent": {"configured": True, "reachable": False, "maintenance": True},
            "radarr": {"configured": True, "reachable": False, "maintenance": True},
        }
    )
    arr_mock = AsyncMock(
        return_value={
            "radarr": [],
            "sonarr": [],
            "degraded": {},
            "status": {"radarr": "maintenance", "sonarr": "unconfigured"},
        }
    )

    # Maintenance download telemetry must not emit composite "downloads" degraded key.
    monkeypatch.setattr(
        downloads_mod,
        "get_admin_stuck_downloads_summary",
        AsyncMock(
            return_value={
                "available": False,
                "maintenance": True,
                "reason": "qBittorrent is in maintenance mode; Radarr is in maintenance mode",
                "stuck_count": 0,
                "needs_owner_count": 0,
            }
        ),
    )
    health_maint = await admin_ops.get_server_health(
        db,
        include_activity=False,
        probe_integrations_fn=probe_mock,
        arr_health_fn=arr_mock,
    )
    assert "downloads" not in health_maint["degraded"]

    # Genuine unavailable download telemetry (without maintenance=True) must still emit "downloads".
    monkeypatch.setattr(
        downloads_mod,
        "get_admin_stuck_downloads_summary",
        AsyncMock(
            return_value={
                "available": False,
                "reason": "Upstream timeout",
                "stuck_count": 0,
                "needs_owner_count": 0,
            }
        ),
    )
    health_outage = await admin_ops.get_server_health(
        db,
        include_activity=False,
        probe_integrations_fn=probe_mock,
        arr_health_fn=arr_mock,
    )
    assert "downloads" in health_outage["degraded"]


@pytest.mark.asyncio
async def test_warm_cached_client_method_raises_maintenance_immediately_without_cache_clear(
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    radarr.get_queue.cache_clear()

    calls = 0

    async def fake_get(path: str, **kwargs):
        nonlocal calls
        calls += 1
        return {"records": [{"id": 101, "title": "Dune"}]}

    monkeypatch.setattr(radarr, "get", fake_get)

    warm = await radarr.get_queue()
    assert len(warm) == 1
    assert calls == 1
    assert radarr.get_queue.cache_has(radarr) is True
    assert radarr.get_queue.cache_get(radarr) == warm

    # Enabling maintenance must immediately gate warm cached reads even without cache_clear().
    set_service_maintenance("radarr", True)
    with pytest.raises(ServiceMaintenanceError) as exc_info:
        await radarr.get_queue()
    assert exc_info.value.service == "radarr"
    assert radarr.get_queue.cache_has(radarr) is False
    assert radarr.get_queue.cache_get(radarr) is None
    assert calls == 1


@pytest.mark.asyncio
async def test_inflight_cached_client_method_does_not_repopulate_after_maintenance_toggle(
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    radarr.get_queue.cache_clear()

    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def fake_get(path: str, **kwargs):
        nonlocal calls
        calls += 1
        call_num = calls
        if call_num == 1:
            started.set()
            await release.wait()
        return {"records": [{"id": call_num}]}

    monkeypatch.setattr(radarr, "get", fake_get)

    inflight = asyncio.create_task(radarr.get_queue())
    await started.wait()

    # Mimic admin maintenance toggle while the request is in flight.
    set_service_maintenance("radarr", True)
    radarr.get_queue.cache_clear()

    with pytest.raises(ServiceMaintenanceError):
        await radarr.get_queue()

    # Pre-toggle caller finishes cleanly, but must not repopulate the cache.
    release.set()
    assert await inflight == [{"id": 1}]

    set_service_maintenance("radarr", False)
    assert radarr.get_queue.cache_has(radarr) is False
    assert await radarr.get_queue() == [{"id": 2}]
    assert calls == 2


@pytest.mark.asyncio
async def test_service_tagged_module_cache_respects_maintenance_and_blocks_repopulation():
    from app.integrations.base import async_ttl_cache

    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60, service="tautulli")
    async def _sample_cached_helper(key: str) -> str:
        nonlocal calls
        calls += 1
        call_num = calls
        if call_num == 2:
            started.set()
            await release.wait()
        return f"{key}:{call_num}"

    assert await _sample_cached_helper("u1") == "u1:1"
    assert _sample_cached_helper.cache_has("u1") is True
    assert _sample_cached_helper.cache_get("u1") == "u1:1"

    # Maintenance immediately gates warm module-level cache reads without cache_clear().
    set_service_maintenance("tautulli", True)
    with pytest.raises(ServiceMaintenanceError) as exc_info:
        await _sample_cached_helper("u1")
    assert exc_info.value.service == "tautulli"
    assert _sample_cached_helper.cache_has("u1") is False
    assert _sample_cached_helper.cache_get("u1") is None
    assert calls == 1

    # In-flight call must not repopulate cache if maintenance is toggled mid-flight.
    set_service_maintenance("tautulli", False)
    _sample_cached_helper.cache_clear()
    inflight = asyncio.create_task(_sample_cached_helper("u2"))
    await started.wait()

    set_service_maintenance("tautulli", True)
    release.set()
    assert await inflight == "u2:2"

    set_service_maintenance("tautulli", False)
    assert _sample_cached_helper.cache_has("u2") is False
    assert await _sample_cached_helper("u2") == "u2:3"
    assert calls == 3


@pytest.mark.asyncio
async def test_admin_maintenance_and_reset_breaker_clear_tautulli_client_and_module_caches(
    as_owner: TestClient,
    monkeypatch,
):
    from app.routers import status as status_router

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    async def fake_probe():
        return {"configured": True, "reachable": True, "maintenance": False}

    async def fake_call(cmd: str, **params):
        if cmd == "get_history":
            return {
                "data": [
                    {
                        "row_id": 901,
                        "title": "Dune",
                        "player": "Samsung TV",
                        "platform": "Tizen",
                        "transcode_decision": "transcode",
                    },
                    {
                        "row_id": 902,
                        "title": "Arrival",
                        "player": "Samsung TV",
                        "platform": "Tizen",
                        "transcode_decision": "transcode",
                    },
                ]
            }
        if cmd == "get_stream_data":
            return {
                "video_full_resolution": "1080p",
                "stream_video_full_resolution": "720p",
                "stream_subtitle_decision": "copy",
            }
        return {}

    monkeypatch.setattr(tautulli, "probe", fake_probe)
    monkeypatch.setattr(tautulli, "command", fake_call)

    # Populate both tautulli.get_stream_data (client cache) and _compute_playback_checkup (module cache).
    issue = await status_router._compute_playback_checkup("1001")
    assert issue is not None and issue["kind"] == "quality_downscale"
    assert status_router._compute_playback_checkup.cache_has("1001") is True
    assert tautulli.get_stream_data.cache_has(tautulli, 901) is True

    # PATCH /api/admin/integrations/tautulli clears both client and module caches.
    r_on = as_owner.patch("/api/admin/integrations/tautulli", json={"maintenance": True})
    assert r_on.status_code == 200
    r_off = as_owner.patch("/api/admin/integrations/tautulli", json={"maintenance": False})
    assert r_off.status_code == 200
    assert status_router._compute_playback_checkup.cache_has("1001") is False
    assert tautulli.get_stream_data.cache_has(tautulli, 901) is False

    # Repopulate both caches, then call POST /api/admin/integrations/tautulli/reset-breaker.
    issue2 = await status_router._compute_playback_checkup("1001")
    assert issue2 is not None and issue2["kind"] == "quality_downscale"
    assert status_router._compute_playback_checkup.cache_has("1001") is True
    assert tautulli.get_stream_data.cache_has(tautulli, 901) is True

    r_reset = as_owner.post("/api/admin/integrations/tautulli/reset-breaker")
    assert r_reset.status_code == 200
    assert status_router._compute_playback_checkup.cache_has("1001") is False
    assert tautulli.get_stream_data.cache_has(tautulli, 901) is False


@pytest.mark.asyncio
async def test_admin_maintenance_and_reset_breaker_clear_plex_caches_and_skip_none_miss(
    as_owner: TestClient,
    monkeypatch,
):
    from app import media_requests
    from app.config import settings

    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")

    async def fake_probe():
        return {"configured": True, "reachable": True, "maintenance": False}

    search_payload: list[dict] = []
    get_calls = 0

    async def fake_get(path: str, **kwargs):
        nonlocal get_calls
        get_calls += 1
        return {
            "MediaContainer": {
                "Metadata": list(search_payload),
            }
        }

    monkeypatch.setattr(plex, "probe", fake_probe)
    monkeypatch.setattr(plex, "get", fake_get)

    # 1. None miss from _resolve_plex_url is not cached for 300 seconds.
    miss_url = await media_requests._resolve_plex_url("Dune", 2021, "movie")
    assert miss_url is None
    assert media_requests._resolve_plex_url.cache_has("Dune", 2021, "movie") is False

    # Clear plex.search cache so the next lookup hits Plex with a match and caches the URL.
    plex.search.cache_clear()
    search_payload.append(
        {"title": "Dune", "type": "movie", "year": 2021, "ratingKey": "4242"}
    )
    hit_url = await media_requests._resolve_plex_url("Dune", 2021, "movie")
    assert hit_url is not None and "4242" in hit_url
    assert media_requests._resolve_plex_url.cache_has("Dune", 2021, "movie") is True
    assert plex.search.cache_has(plex, "Dune", limit=5) is True

    # 2. PATCH /api/admin/integrations/plex clears both plex client caches and _resolve_plex_url.
    r_on = as_owner.patch("/api/admin/integrations/plex", json={"maintenance": True})
    assert r_on.status_code == 200
    r_off = as_owner.patch("/api/admin/integrations/plex", json={"maintenance": False})
    assert r_off.status_code == 200
    assert media_requests._resolve_plex_url.cache_has("Dune", 2021, "movie") is False
    assert plex.search.cache_has(plex, "Dune", limit=5) is False

    # 3. POST /api/admin/integrations/plex/reset-breaker clears both plex client caches and _resolve_plex_url.
    hit_url2 = await media_requests._resolve_plex_url("Dune", 2021, "movie")
    assert hit_url2 is not None and "4242" in hit_url2
    assert media_requests._resolve_plex_url.cache_has("Dune", 2021, "movie") is True
    assert plex.search.cache_has(plex, "Dune", limit=5) is True

    r_reset = as_owner.post("/api/admin/integrations/plex/reset-breaker")
    assert r_reset.status_code == 200
    assert media_requests._resolve_plex_url.cache_has("Dune", 2021, "movie") is False
    assert plex.search.cache_has(plex, "Dune", limit=5) is False


