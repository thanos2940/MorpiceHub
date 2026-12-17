"""End-to-end tests for integration maintenance state across backend error handling,
watchdog loops, composite routers, and download telemetry.
"""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app import push
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.discord import discord
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubMaintenanceError, omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import Role, SubtitleRequest, User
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
        assert await check_quality_coach_once(state) == 0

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
    warning_msgs = [r.message for r in _warnings_only(caplog.records)]
    assert all("radarr" not in m.lower() for m in warning_msgs)
    assert any("sonarr" in m.lower() for m in warning_msgs)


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
