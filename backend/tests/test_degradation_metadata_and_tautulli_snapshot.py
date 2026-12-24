"""Unit tests for shared degradation metadata and single-snapshot Tautulli fetches."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.agent import handlers
from app.errors import extract_degradation_metadata, retry_after_seconds
from app.integrations import onboarding
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import Role, User
from app.services import admin_ops


def test_extract_degradation_metadata_and_retry_after_seconds():
    maint_meta = extract_degradation_metadata(
        ServiceMaintenanceError("tautulli"),
        service_label="Tautulli",
    )
    assert maint_meta.maintenance is True
    assert maint_meta.retry_after is None
    assert maint_meta.reason == "Tautulli is in maintenance mode"
    assert maint_meta.as_dict() == {
        "reason": "Tautulli is in maintenance mode",
        "maintenance": True,
    }

    cb_err = CircuitBreakerOpenError("plex", 27)
    assert retry_after_seconds(cb_err) == 27
    cb_meta = extract_degradation_metadata(cb_err, service_label="Plex")
    assert cb_meta.maintenance is False
    assert cb_meta.retry_after == 27
    assert cb_meta.reason == "Plex is temporarily unavailable (retry in 27s)"
    assert cb_meta.as_dict() == {
        "reason": "Plex is temporarily unavailable (retry in 27s)",
        "retry_after": 27,
    }

    secret_err = IntegrationError(
        "pulsarr",
        "GET http://pulsarr.test/v1/stats?apikey=topsecret999 failed",
    )
    assert retry_after_seconds(secret_err) is None
    raw_meta = extract_degradation_metadata(secret_err)
    assert raw_meta.maintenance is False
    assert raw_meta.retry_after is None
    assert "topsecret999" not in raw_meta.reason

    labeled_meta = extract_degradation_metadata(secret_err, service_label="Pulsarr")
    assert labeled_meta.reason == "Pulsarr is not responding"
    assert labeled_meta.retry_after is None


def test_admin_attention_reports_maintenance_and_degraded_metadata(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    # 1. Pre-check maintenance flag
    set_service_maintenance("pulsarr", True)
    try:
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="app.services.admin_ops"):
            resp_flag = as_owner.get("/api/admin/attention")
        assert resp_flag.status_code == 200
        assert resp_flag.json() == {
            "open_escalations": 0,
            "pending_approvals": 0,
            "maintenance": ["pulsarr"],
        }
        assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    finally:
        set_service_maintenance("pulsarr", False)

    # 2. Mid-flight ServiceMaintenanceError
    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(side_effect=ServiceMaintenanceError("pulsarr")),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.services.admin_ops"):
        resp_maint = as_owner.get("/api/admin/attention")
    assert resp_maint.status_code == 200
    assert resp_maint.json() == {
        "open_escalations": 0,
        "pending_approvals": 0,
        "maintenance": ["pulsarr"],
    }
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    # 3. IntegrationError -> degraded map with redacted message
    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(
            side_effect=IntegrationError(
                "pulsarr",
                "GET http://pulsarr.test:3003/v1/approval/stats?apikey=leakme123 timeout",
            )
        ),
    )
    resp_err = as_owner.get("/api/admin/attention")
    assert resp_err.status_code == 200
    body = resp_err.json()
    assert body["open_escalations"] == 0
    assert body["pending_approvals"] == 0
    assert "pulsarr" in body["degraded"]
    assert "leakme123" not in body["degraded"]["pulsarr"]
    assert "maintenance" not in body


def test_admin_approvals_logs_and_reports_degraded_when_stats_fail(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(
        pulsarr,
        "get_all_pending_approvals",
        AsyncMock(
            return_value=[
                {
                    "id": "req-1",
                    "title": "Dune: Part Two",
                    "media_type": "movie",
                    "status": "pending",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(
            side_effect=IntegrationError(
                "pulsarr",
                "HTTP 502 from http://pulsarr.test:3003/v1/approval/stats?apikey=secret99",
                status_code=502,
            )
        ),
    )

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.services.admin_ops"):
        resp = as_owner.get("/api/admin/approvals")

    assert resp.status_code == 200
    body = resp.json()
    assert body["configured"] is True
    assert len(body["approvals"]) == 1
    assert body["approvals"][0]["id"] == "req-1"
    assert body["stats"] == {}
    assert "pulsarr" in body["degraded"]
    assert "secret99" not in body["degraded"]["pulsarr"]
    warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
    assert len(warnings) == 1
    assert "secret99" not in warnings[0]

    # CircuitBreakerOpenError logs at DEBUG (0 warnings) and still reports degraded
    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", 19)),
    )
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.services.admin_ops"):
        resp_cb = as_owner.get("/api/admin/approvals")
    assert resp_cb.status_code == 200
    cb_body = resp_cb.json()
    assert "pulsarr" in cb_body["degraded"]
    assert "19" in cb_body["degraded"]["pulsarr"]
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


def test_admin_server_status_calls_get_activity_once_and_never_masks_failure(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    activity_mock = AsyncMock(
        return_value={
            "stream_count": 1,
            "stream_count_direct_play": 1,
            "stream_count_direct_stream": 0,
            "total_bandwidth": 15000,
            "lan_bandwidth": 15000,
            "wan_bandwidth": 0,
            "sessions": [
                {
                    "session_key": "s-1",
                    "user_id": "42",
                    "friendly_name": "Nikos",
                    "title": "Interstellar",
                    "media_type": "movie",
                    "state": "playing",
                    "transcode_decision": "direct play",
                }
            ],
        }
    )
    monkeypatch.setattr(tautulli, "get_activity", activity_mock)

    resp_ok = as_owner.get("/api/status")
    assert resp_ok.status_code == 200
    ok_body = resp_ok.json()
    assert ok_body["available"] is True
    assert ok_body["telemetry_state"] == "online"
    assert ok_body["stream_count"] == 1
    assert len(ok_body["sessions"]) == 1
    assert ok_body["sessions"][0]["title"] == "Interstellar"
    assert activity_mock.await_count == 1

    # Failure path: single get_activity call, never reports available: True with sessions: []
    failing_mock = AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 22))
    monkeypatch.setattr(tautulli, "get_activity", failing_mock)

    resp_cb = as_owner.get("/api/status")
    assert resp_cb.status_code == 200
    cb_body = resp_cb.json()
    assert cb_body["available"] is False
    assert cb_body["is_online"] is False
    assert cb_body["telemetry_state"] == "error"
    assert cb_body["retry_after"] == 22
    assert "22s" in cb_body["reason"]
    assert cb_body["sessions"] == []
    assert failing_mock.await_count == 1


def test_viewer_server_status_preserves_privacy_and_exposes_retry_after(
    as_viewer: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(
        tautulli,
        "get_activity",
        AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 15)),
    )

    resp = as_viewer.get("/api/status")
    assert resp.status_code == 200
    body = resp.json()
    assert body["available"] is False
    assert body["telemetry_state"] == "error"
    assert body["retry_after"] == 15
    assert "sessions" not in body
    assert "arr_health" not in body
    assert "disks" not in body


def test_my_status_returns_reason_and_retry_after_on_errors(
    as_viewer: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    monkeypatch.setattr(
        tautulli,
        "get_user_sessions",
        AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 33)),
    )
    resp_cb = as_viewer.get("/api/status/me")
    assert resp_cb.status_code == 200
    assert resp_cb.json() == {
        "sessions": [],
        "available": False,
        "reason": "Tautulli is temporarily unavailable (retry in 33s)",
        "retry_after": 33,
    }

    monkeypatch.setattr(
        tautulli,
        "get_user_sessions",
        AsyncMock(side_effect=IntegrationError("tautulli", "connection refused")),
    )
    resp_err = as_viewer.get("/api/status/me")
    assert resp_err.status_code == 200
    err_body = resp_err.json()
    assert err_body["available"] is False
    assert err_body["sessions"] == []
    assert err_body["reason"] == "Tautulli is not responding"
    assert "retry_after" not in err_body


def test_plex_libraries_includes_retry_after_when_breaker_open(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(
        onboarding,
        "get_plex_libraries",
        AsyncMock(side_effect=CircuitBreakerOpenError("plex", 41)),
    )
    resp_cb = as_owner.get("/api/admin/plex/libraries")
    assert resp_cb.status_code == 200
    body_cb = resp_cb.json()
    assert body_cb["libraries"] == []
    assert body_cb["libraries_error"]["error_code"] == "service_temporarily_unavailable"
    assert body_cb["libraries_error"]["retry_after"] == 41

    monkeypatch.setattr(
        onboarding,
        "get_plex_libraries",
        AsyncMock(side_effect=IntegrationError("plex", "HTTP 502")),
    )
    resp_err = as_owner.get("/api/admin/plex/libraries")
    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["libraries_error"]["error_code"] == "plex_libraries_failed"
    assert "retry_after" not in body_err["libraries_error"]


@pytest.mark.asyncio
async def test_prepare_contact_owner_single_snapshot_and_degradation_diagnostics(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    viewer = User(
        plex_uuid="uuid-esc-1",
        plex_user_id="esc-1",
        username="nikos",
        role=Role.USER,
        locale="en",
        tautulli_user_id="101",
    )
    db.add(viewer)
    db.commit()
    db.refresh(viewer)

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    ctx = handlers.ToolContext(user=viewer, session=db)

    # 1. Success path: single get_activity call, filters sessions strictly to caller
    ok_mock = AsyncMock(
        return_value={
            "stream_count": 2,
            "total_bandwidth": 20000,
            "sessions": [
                {
                    "session_key": "mine",
                    "user_id": "101",
                    "friendly_name": "nikos",
                    "title": "Dune",
                    "state": "buffering",
                    "transcode_decision": "transcode",
                },
                {
                    "session_key": "other",
                    "user_id": "999",
                    "friendly_name": "secret_user",
                    "title": "Private Movie",
                    "state": "playing",
                    "transcode_decision": "direct play",
                },
            ],
        }
    )
    monkeypatch.setattr(tautulli, "get_activity", ok_mock)
    res_ok = await handlers.prepare_contact_owner(ctx, "Buffering")
    assert ok_mock.await_count == 1
    diag_ok = res_ok["confirmation"]["diagnostics"]
    assert len(diag_ok["sessions"]) == 1
    assert diag_ok["sessions"][0]["title"] == "Dune"
    assert diag_ok["server_load"]["stream_count"] == 2
    assert "degraded" not in diag_ok
    assert "maintenance" not in diag_ok

    # 2. CircuitBreakerOpenError: single get_activity call, records degraded + retry_after, 0 warnings
    cb_mock = AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 25))
    monkeypatch.setattr(tautulli, "get_activity", cb_mock)
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.agent.handlers"):
        res_cb = await handlers.prepare_contact_owner(ctx, "Playback broken")
    assert cb_mock.await_count == 1
    diag_cb = res_cb["confirmation"]["diagnostics"]
    assert diag_cb["sessions"] == []
    assert "server_load" not in diag_cb
    assert diag_cb["degraded"] == {
        "tautulli": "Tautulli is temporarily unavailable (retry in 25s)"
    }
    assert diag_cb["retry_after"] == 25
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    # 3. Generic IntegrationError: single get_activity call, records degraded without retry_after
    err_mock = AsyncMock(side_effect=IntegrationError("tautulli", "connection refused"))
    monkeypatch.setattr(tautulli, "get_activity", err_mock)
    res_err = await handlers.prepare_contact_owner(ctx, "Playback broken")
    assert err_mock.await_count == 1
    diag_err = res_err["confirmation"]["diagnostics"]
    assert diag_err["sessions"] == []
    assert diag_err["degraded"] == {"tautulli": "Tautulli is not responding"}
    assert "retry_after" not in diag_err

    # 4. Maintenance mode: 0 get_activity calls, records maintenance
    never_mock = AsyncMock(side_effect=AssertionError("Tautulli must not be called in maintenance"))
    monkeypatch.setattr(tautulli, "get_activity", never_mock)
    set_service_maintenance("tautulli", True)
    try:
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="app.agent.handlers"):
            res_maint = await handlers.prepare_contact_owner(ctx, "Playback broken")
        assert never_mock.await_count == 0
        diag_maint = res_maint["confirmation"]["diagnostics"]
        assert diag_maint["sessions"] == []
        assert diag_maint["maintenance"] == ["tautulli"]
        assert "degraded" not in diag_maint
        assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    finally:
        set_service_maintenance("tautulli", False)


@pytest.mark.asyncio
async def test_get_live_sessions_uses_single_tautulli_activity_call(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    activity_mock = AsyncMock(
        return_value={
            "stream_count": 1,
            "total_bandwidth": 9000,
            "sessions": [
                {
                    "session_key": "k1",
                    "user_id": "7",
                    "friendly_name": "Alex",
                    "title": "Arrival",
                    "state": "playing",
                    "transcode_decision": "direct play",
                }
            ],
        }
    )
    monkeypatch.setattr(tautulli, "get_activity", activity_mock)

    res = await admin_ops.get_live_sessions()
    assert res["available"] is True
    assert len(res["sessions"]) == 1
    assert res["server_load"]["stream_count"] == 1
    assert activity_mock.await_count == 1
