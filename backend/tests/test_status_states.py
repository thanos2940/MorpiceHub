"""Unit tests for explicit telemetry_state and per-service Arr health statuses."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.tautulli import tautulli
from app.routers.status import get_arr_health_summary


@pytest.mark.asyncio
async def test_arr_health_summary_unconfigured(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")

    summary = await get_arr_health_summary()

    assert summary["radarr"] == []
    assert summary["sonarr"] == []
    assert summary["degraded"] == {}
    assert summary["status"] == {
        "radarr": "unconfigured",
        "sonarr": "unconfigured",
    }


@pytest.mark.asyncio
async def test_arr_health_summary_healthy_and_warnings(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    monkeypatch.setattr(radarr, "get_health", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        sonarr,
        "get_health",
        AsyncMock(
            return_value=[
                {
                    "type": "warning",
                    "message": "Indexer unavailable",
                    "source": "IndexerStatusCheck",
                }
            ]
        ),
    )

    summary = await get_arr_health_summary()

    assert summary["radarr"] == []
    assert len(summary["sonarr"]) == 1
    assert summary["degraded"] == {}
    assert summary["status"] == {
        "radarr": "healthy",
        "sonarr": "warnings",
    }


@pytest.mark.asyncio
async def test_arr_health_summary_error_and_unconfigured(monkeypatch):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")

    monkeypatch.setattr(
        radarr,
        "get_health",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 503: unavailable", status_code=503)),
    )

    summary = await get_arr_health_summary()

    assert summary["radarr"] == []
    assert summary["sonarr"] == []
    assert "radarr" in summary["degraded"]
    assert "sonarr" not in summary["degraded"]
    assert summary["status"] == {
        "radarr": "error",
        "sonarr": "unconfigured",
    }


def test_server_status_tautulli_unconfigured_owner(as_owner: TestClient, monkeypatch):
    monkeypatch.setattr(tautulli, "base_url", "")
    monkeypatch.setattr(tautulli, "api_key", "")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")

    owner_resp = as_owner.get("/api/status")
    assert owner_resp.status_code == 200
    owner_data = owner_resp.json()
    assert owner_data["available"] is False
    assert owner_data["is_online"] is False
    assert owner_data["telemetry_state"] == "unconfigured"
    assert owner_data["arr_health"]["status"] == {
        "radarr": "unconfigured",
        "sonarr": "unconfigured",
    }


def test_server_status_tautulli_unconfigured_viewer_privacy(as_viewer: TestClient, monkeypatch):
    monkeypatch.setattr(tautulli, "base_url", "")
    monkeypatch.setattr(tautulli, "api_key", "")

    viewer_resp = as_viewer.get("/api/status")
    assert viewer_resp.status_code == 200
    viewer_data = viewer_resp.json()
    assert viewer_data["telemetry_state"] == "unconfigured"
    assert "arr_health" not in viewer_data
    assert "sessions" not in viewer_data
    assert "disks" not in viewer_data


def test_server_status_tautulli_error_owner(as_owner: TestClient, monkeypatch):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(
        tautulli,
        "get_server_load",
        AsyncMock(side_effect=IntegrationError("tautulli", "connection refused")),
    )

    owner_resp = as_owner.get("/api/status")
    assert owner_resp.status_code == 200
    owner_data = owner_resp.json()
    assert owner_data["available"] is False
    assert owner_data["is_online"] is False
    assert owner_data["telemetry_state"] == "error"
    assert "arr_health" in owner_data


def test_server_status_tautulli_error_viewer_privacy(as_viewer: TestClient, monkeypatch):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(
        tautulli,
        "get_server_load",
        AsyncMock(side_effect=IntegrationError("tautulli", "connection refused")),
    )

    viewer_resp = as_viewer.get("/api/status")
    assert viewer_resp.status_code == 200
    viewer_data = viewer_resp.json()
    assert viewer_data["telemetry_state"] == "error"
    assert "arr_health" not in viewer_data
    assert "sessions" not in viewer_data


def test_server_status_tautulli_online_and_degraded(as_owner: TestClient, monkeypatch):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(tautulli, "get_activity", AsyncMock(return_value={"sessions": []}))

    base_load = {
        "stream_count": 1,
        "transcode_count": 0,
        "direct_play_count": 1,
        "direct_stream_count": 0,
        "buffering_count": 0,
        "paused_count": 0,
        "total_bandwidth_mbps": 12.5,
        "lan_bandwidth_mbps": 12.5,
        "wan_bandwidth_mbps": 0.0,
        "load": "light",
    }
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(return_value=base_load))

    online_resp = as_owner.get("/api/status")
    assert online_resp.status_code == 200
    online_data = online_resp.json()
    assert online_data["available"] is True
    assert online_data["is_online"] is True
    assert online_data["telemetry_state"] == "online"

    heavy_load = {**base_load, "transcode_count": 3, "load": "heavy"}
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(return_value=heavy_load))

    degraded_resp = as_owner.get("/api/status")
    assert degraded_resp.status_code == 200
    degraded_data = degraded_resp.json()
    assert degraded_data["available"] is True
    assert degraded_data["is_online"] is True
    assert degraded_data["telemetry_state"] == "degraded"


def test_admin_overview_arr_health_fallback_marks_error(as_owner: TestClient, monkeypatch):
    monkeypatch.setattr("app.routers.admin._probe_integrations", AsyncMock(return_value={}))
    monkeypatch.setattr(
        "app.routers.admin.get_arr_health_summary",
        AsyncMock(side_effect=RuntimeError("boom")),
    )

    resp = as_owner.get("/api/admin/overview")
    assert resp.status_code == 200
    data = resp.json()
    assert data["arr_health"] == {
        "radarr": [],
        "sonarr": [],
        "degraded": {},
        "status": {"radarr": "error", "sonarr": "error"},
    }
    assert "arr_health" in data["degraded"]
