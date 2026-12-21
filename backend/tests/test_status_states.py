"""Unit tests for explicit telemetry_state and per-service Arr health statuses."""

from __future__ import annotations

import asyncio
import threading
import time
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError, ServiceMaintenanceError
from app.integrations.tautulli import tautulli
from app.models import Role, User
from app.routers import status as status_router
from app.routers.status import get_arr_health_summary, server_status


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


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("scenario", "expected_state", "expected_in_flight"),
    [
        ("online", "online", 3),
        ("integration_error", "error", 3),
        ("maintenance_exc", "maintenance", 3),
        ("unconfigured", "unconfigured", 2),
        ("maintenance_flag", "maintenance", 2),
    ],
)
async def test_server_status_admin_probes_run_concurrently(
    scenario: str,
    expected_state: str,
    expected_in_flight: int,
    monkeypatch: pytest.MonkeyPatch,
):
    delay_s = 0.2
    lock = threading.Lock()
    in_flight = 0
    max_in_flight = 0

    def _enter_probe() -> None:
        nonlocal in_flight, max_in_flight
        with lock:
            in_flight += 1
            if in_flight > max_in_flight:
                max_in_flight = in_flight

    def _leave_probe() -> None:
        nonlocal in_flight
        with lock:
            in_flight -= 1

    expected_arr = {
        "radarr": [],
        "sonarr": [],
        "degraded": {},
        "status": {"radarr": "healthy", "sonarr": "healthy"},
    }
    expected_disks = [
        {
            "path": "/media",
            "total_gb": 1000.0,
            "used_gb": 400.0,
            "free_gb": 600.0,
            "warn_gb": 50.0,
            "recover_gb": 75.0,
            "low": False,
        }
    ]
    base_load = {
        "stream_count": 1,
        "transcode_count": 0,
        "direct_play_count": 1,
        "direct_stream_count": 0,
        "buffering_count": 0,
        "paused_count": 0,
        "total_bandwidth_mbps": 12.0,
        "lan_bandwidth_mbps": 12.0,
        "wan_bandwidth_mbps": 0.0,
        "load": "light",
    }

    async def delayed_arr_health():
        _enter_probe()
        try:
            await asyncio.sleep(delay_s)
            return expected_arr
        finally:
            _leave_probe()

    def delayed_disk_metrics():
        _enter_probe()
        try:
            time.sleep(delay_s)
            return expected_disks
        finally:
            _leave_probe()

    load_called = False

    async def delayed_server_load():
        nonlocal load_called
        load_called = True
        _enter_probe()
        try:
            await asyncio.sleep(delay_s)
            if scenario == "integration_error":
                raise IntegrationError("tautulli", "timeout")
            if scenario == "maintenance_exc":
                raise ServiceMaintenanceError("tautulli")
            return base_load
        finally:
            _leave_probe()

    activity_mock = AsyncMock(return_value={"sessions": []})

    monkeypatch.setattr(status_router, "get_arr_health_summary", delayed_arr_health)
    monkeypatch.setattr(status_router, "get_disk_metrics", delayed_disk_metrics)
    monkeypatch.setattr(status_router, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(tautulli, "get_server_load", delayed_server_load)
    monkeypatch.setattr(tautulli, "get_activity", activity_mock)

    if scenario == "unconfigured":
        monkeypatch.setattr(tautulli, "base_url", "")
        monkeypatch.setattr(tautulli, "api_key", "")
    else:
        monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
        monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    if scenario == "maintenance_flag":
        monkeypatch.setattr(
            status_router,
            "is_service_in_maintenance",
            lambda name: name == "tautulli",
        )

    admin_user = User(id=1, username="admin", plex_id="1", role=Role.ADMIN)
    t0 = time.perf_counter()
    result = await server_status(user=admin_user)
    elapsed = time.perf_counter() - t0

    assert result["telemetry_state"] == expected_state
    assert result["arr_health"] == expected_arr
    assert result["disks"] == expected_disks
    assert result["sessions"] == []

    if scenario == "online":
        assert result["available"] is True
        assert result["is_online"] is True
        assert result["stream_count"] == 1
        assert load_called is True
        activity_mock.assert_awaited_once()
    else:
        assert result["available"] is False
        assert result["is_online"] is False
        activity_mock.assert_not_awaited()
        if scenario in {"unconfigured", "maintenance_flag"}:
            assert load_called is False
        else:
            assert load_called is True
        if scenario in {"maintenance_flag", "maintenance_exc"}:
            assert result["maintenance"] is True

    assert max_in_flight == expected_in_flight, (
        f"Expected {expected_in_flight} concurrent probes for {scenario}, saw {max_in_flight}"
    )
    sequential_floor = delay_s * expected_in_flight
    assert elapsed < sequential_floor - 0.05, (
        f"Admin status probes ran too slowly for {scenario}: {elapsed:.3f}s "
        f"(sequential floor {sequential_floor:.3f}s)"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_probe", ["load", "arr", "disks"])
async def test_server_status_admin_reraises_unexpected_probe_errors(
    failing_probe: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(status_router, "is_service_in_maintenance", lambda _name: False)

    if failing_probe == "load":
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(side_effect=RuntimeError("unexpected load failure")),
        )
    else:
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(return_value={"load": "light"}),
        )

    if failing_probe == "arr":
        monkeypatch.setattr(
            status_router,
            "get_arr_health_summary",
            AsyncMock(side_effect=RuntimeError("unexpected arr failure")),
        )
    else:
        monkeypatch.setattr(
            status_router,
            "get_arr_health_summary",
            AsyncMock(return_value={"radarr": [], "sonarr": [], "degraded": {}, "status": {}}),
        )

    if failing_probe == "disks":

        def _boom_disks():
            raise OSError("disk read failed")

        monkeypatch.setattr(status_router, "get_disk_metrics", _boom_disks)
    else:
        monkeypatch.setattr(status_router, "get_disk_metrics", lambda: [])

    activity_mock = AsyncMock(return_value={"sessions": []})
    monkeypatch.setattr(tautulli, "get_activity", activity_mock)

    admin_user = User(id=1, username="admin", plex_id="1", role=Role.ADMIN)
    expected_exc = OSError if failing_probe == "disks" else RuntimeError
    with pytest.raises(expected_exc):
        await server_status(user=admin_user)
    activity_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_server_status_viewer_never_triggers_admin_probes(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(status_router, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(return_value={"load": "light"}))

    arr_mock = AsyncMock(side_effect=AssertionError("viewer must not probe arr health"))
    disk_called = False

    def _forbid_disks():
        nonlocal disk_called
        disk_called = True
        raise AssertionError("viewer must not probe disks")

    activity_mock = AsyncMock(side_effect=AssertionError("viewer must not probe activity"))

    monkeypatch.setattr(status_router, "get_arr_health_summary", arr_mock)
    monkeypatch.setattr(status_router, "get_disk_metrics", _forbid_disks)
    monkeypatch.setattr(tautulli, "get_activity", activity_mock)

    viewer_user = User(id=2, username="viewer", plex_id="2", role=Role.USER)
    result = await server_status(user=viewer_user)

    assert result["available"] is True
    assert result["is_online"] is True
    assert result["telemetry_state"] == "online"
    assert "sessions" not in result
    assert "arr_health" not in result
    assert "disks" not in result
    assert disk_called is False
    arr_mock.assert_not_awaited()
    activity_mock.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["maintenance_flag", "maintenance_exc"])
async def test_server_status_viewer_maintenance_sets_flag_and_hides_admin_keys(
    scenario: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(
        status_router,
        "is_service_in_maintenance",
        lambda name: scenario == "maintenance_flag" and name == "tautulli",
    )
    monkeypatch.setattr(
        tautulli,
        "get_server_load",
        AsyncMock(side_effect=ServiceMaintenanceError("tautulli")),
    )

    arr_mock = AsyncMock(side_effect=AssertionError("viewer must not probe arr health"))
    disk_called = False

    def _forbid_disks():
        nonlocal disk_called
        disk_called = True
        raise AssertionError("viewer must not probe disks")

    monkeypatch.setattr(status_router, "get_arr_health_summary", arr_mock)
    monkeypatch.setattr(status_router, "get_disk_metrics", _forbid_disks)

    viewer_user = User(id=2, username="viewer", plex_id="2", role=Role.USER)
    result = await server_status(user=viewer_user)

    assert result["available"] is False
    assert result["is_online"] is False
    assert result["maintenance"] is True
    assert result["telemetry_state"] == "maintenance"
    assert result["reason"] == "Tautulli is in maintenance mode"
    assert "sessions" not in result
    assert "arr_health" not in result
    assert "disks" not in result
    assert disk_called is False
    arr_mock.assert_not_awaited()
