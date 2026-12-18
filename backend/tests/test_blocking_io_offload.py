"""Regression tests verifying blocking disk, backup file, and updater I/O run off the event loop."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from app import updater, watchdog
from app.auth.deps import get_current_user, require_admin
from app.integrations.base import IntegrationError, ServiceMaintenanceError
from app.integrations.tautulli import tautulli
from app.main import app
from app.models import Role, User
from app.routers import status as status_router


@pytest.mark.parametrize(
    "scenario",
    [
        "unconfigured",
        "maintenance_flag",
        "maintenance_exc",
        "integration_error",
        "online",
    ],
)
def test_server_status_offloads_disk_metrics_on_all_five_admin_paths(
    scenario: str,
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    loop_thread_ids: list[int] = []
    disk_thread_ids: list[int] = []

    async def _arr_health_record_thread():
        loop_thread_ids.append(threading.get_ident())
        return {
            "radarr": [],
            "sonarr": [],
            "degraded": {},
            "status": {"radarr": "unconfigured", "sonarr": "unconfigured"},
        }

    def _disk_record_thread():
        disk_thread_ids.append(threading.get_ident())
        return [
            {
                "path": "/",
                "total_gb": 500.0,
                "used_gb": 200.0,
                "free_gb": 300.0,
                "warn_gb": 50.0,
                "recover_gb": 75.0,
                "low": False,
            }
        ]

    monkeypatch.setattr(status_router, "get_arr_health_summary", _arr_health_record_thread)
    monkeypatch.setattr(status_router, "get_disk_metrics", _disk_record_thread)
    monkeypatch.setattr(status_router, "is_service_in_maintenance", lambda _name: False)

    if scenario == "unconfigured":
        monkeypatch.setattr(tautulli, "base_url", "")
        monkeypatch.setattr(tautulli, "api_key", "")
    else:
        monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
        monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    if scenario == "maintenance_flag":
        monkeypatch.setattr(status_router, "is_service_in_maintenance", lambda name: name == "tautulli")
    elif scenario == "maintenance_exc":
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(side_effect=ServiceMaintenanceError("tautulli")),
        )
    elif scenario == "integration_error":
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(side_effect=IntegrationError("tautulli", "connection refused")),
        )
    elif scenario == "online":
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(
                return_value={
                    "stream_count": 1,
                    "transcode_count": 0,
                    "direct_play_count": 1,
                    "direct_stream_count": 0,
                    "buffering_count": 0,
                    "paused_count": 0,
                    "total_bandwidth_mbps": 10.0,
                    "lan_bandwidth_mbps": 10.0,
                    "wan_bandwidth_mbps": 0.0,
                    "load": "light",
                }
            ),
        )
        monkeypatch.setattr(tautulli, "get_activity", AsyncMock(return_value={"sessions": []}))

    resp = as_owner.get("/api/status")
    assert resp.status_code == 200
    assert len(loop_thread_ids) == 1
    assert len(disk_thread_ids) == 1
    assert disk_thread_ids[0] != loop_thread_ids[0], (
        f"get_disk_metrics ran on event loop thread for scenario={scenario}"
    )
    assert len(resp.json()["disks"]) == 1


@pytest.mark.asyncio
async def test_watchdog_check_once_offloads_disk_reader_per_drive(
    monkeypatch: pytest.MonkeyPatch,
):
    loop_thread_id = threading.get_ident()
    seen_calls: list[tuple[str, int]] = []

    monkeypatch.setattr(
        watchdog,
        "get_disk_thresholds",
        lambda: [("C:\\", 20.0, 30.0), ("D:\\", 50.0, 75.0)],
    )
    monkeypatch.setattr(watchdog.discord, "webhook_url", "")

    async def fake_prober() -> dict[str, bool]:
        return {}

    def record_disk_reader(drive: str) -> tuple[int, int, int] | None:
        seen_calls.append((drive, threading.get_ident()))
        gib = 1024**3
        return (500 * gib, 400 * gib, 100 * gib)

    state = watchdog.WatchdogState()
    result = await watchdog.watchdog_check_once(
        state,
        service_prober=fake_prober,
        disk_reader=record_disk_reader,
        now=1000.0,
    )

    assert result["low_disks"] == []
    assert [drive for drive, _tid in seen_calls] == ["C:\\", "D:\\"]
    for drive, tid in seen_calls:
        assert tid != loop_thread_id, f"disk_reader({drive!r}) ran on event loop thread"


@pytest.mark.asyncio
async def test_check_backup_freshness_offloads_file_io(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    loop_thread_id = threading.get_ident()
    reader_thread_ids: list[int] = []
    monkeypatch.setattr(watchdog.discord, "webhook_url", "")

    orig_reader = watchdog._read_backup_status_file

    def tracked_reader(path: Path) -> str | None:
        reader_thread_ids.append(threading.get_ident())
        return orig_reader(path)

    monkeypatch.setattr(watchdog, "_read_backup_status_file", tracked_reader)

    status_file = tmp_path / "backup_status.json"
    now_ts = datetime(2026, 12, 18, 12, 0, tzinfo=UTC).timestamp()
    status_file.write_text(
        json.dumps({"ok": True, "timestamp": "2026-12-18T10:00:00+00:00"}),
        encoding="utf-8",
    )

    state = watchdog.WatchdogState()
    res = await watchdog.check_backup_freshness(state, status_path=status_file, now_epoch=now_ts)

    assert res["ok"] is True
    assert len(reader_thread_ids) == 1
    assert reader_thread_ids[0] != loop_thread_id, "backup file read ran on event loop thread"


@pytest.mark.asyncio
async def test_updater_check_and_trigger_offload_blocking_io(
    monkeypatch: pytest.MonkeyPatch,
):
    loop_thread_id = threading.get_ident()
    persisted_tids: list[int] = []
    progress_tids: list[int] = []
    worker_is_file_tids: list[int] = []

    updater._state = updater.UpdaterState(repo="thanos2940/MorpiceHub", auto_update_enabled=False)

    def tracked_load_persisted() -> dict[str, str]:
        persisted_tids.append(threading.get_ident())
        return {"last_applied_tag": "v0.1.0", "last_updated_at": "2026-12-01T00:00:00Z"}

    def tracked_in_progress() -> bool:
        progress_tids.append(threading.get_ident())
        return False

    monkeypatch.setattr(updater, "_load_persisted_state", tracked_load_persisted)
    monkeypatch.setattr(updater, "_is_update_in_progress", tracked_in_progress)

    url = "https://api.github.com/repos/thanos2940/MorpiceHub/releases/latest"
    with (
        respx.mock(assert_all_called=True) as mock,
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
        patch.object(updater, "__version__", "0.1.0"),
    ):
        mock.get(url).mock(
            return_value=httpx.Response(
                200,
                json={
                    "tag_name": "v0.2.0",
                    "name": "v0.2.0",
                    "html_url": "https://example.com/v0.2.0",
                    "draft": False,
                },
            )
        )
        check_res = await updater.check_for_update()

    assert check_res["latest_tag"] == "v0.2.0"
    assert check_res["update_available"] is True
    assert len(persisted_tids) == 1 and persisted_tids[0] != loop_thread_id
    assert len(progress_tids) == 1 and progress_tids[0] != loop_thread_id

    orig_is_file = Path.is_file

    def tracked_is_file(self: Path) -> bool:
        if self.name == "apply_update.py":
            worker_is_file_tids.append(threading.get_ident())
        return orig_is_file(self)

    monkeypatch.setattr(Path, "is_file", tracked_is_file)

    fake_proc = MagicMock(pid=54321)
    with (
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
        patch.object(updater.subprocess, "Popen", return_value=fake_proc),
    ):
        trig_res = await updater.trigger_update()

    assert trig_res["started"] is True
    assert len(progress_tids) == 2 and progress_tids[1] != loop_thread_id
    assert len(worker_is_file_tids) == 1 and worker_is_file_tids[0] != loop_thread_id


@pytest.mark.asyncio
async def test_admin_update_status_offloads_io_and_applies_state_on_event_loop(
    monkeypatch: pytest.MonkeyPatch,
):
    loop_thread_id = threading.get_ident()
    persisted_tids: list[int] = []
    progress_tids: list[int] = []
    apply_tids: list[int] = []

    updater._state = updater.UpdaterState(repo="thanos2940/MorpiceHub", auto_update_enabled=False)

    def tracked_load_persisted() -> dict[str, str]:
        persisted_tids.append(threading.get_ident())
        return {"last_applied_tag": "v0.2.0"}

    def tracked_in_progress() -> bool:
        progress_tids.append(threading.get_ident())
        return False

    orig_apply = updater._apply_status_snapshot

    def tracked_apply(persisted: dict, updating: bool) -> dict:
        apply_tids.append(threading.get_ident())
        return orig_apply(persisted, updating)

    monkeypatch.setattr(updater, "_load_persisted_state", tracked_load_persisted)
    monkeypatch.setattr(updater, "_is_update_in_progress", tracked_in_progress)
    monkeypatch.setattr(updater, "_apply_status_snapshot", tracked_apply)

    admin_user = User(id=99, username="thread_admin", plex_id="99", role=Role.ADMIN)
    prev_overrides = dict(app.dependency_overrides)
    app.dependency_overrides[require_admin] = lambda: admin_user
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.get("/api/admin/update/status")
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(prev_overrides)

    assert resp.status_code == 200
    assert resp.json()["last_applied_tag"] == "v0.2.0"
    assert len(persisted_tids) == 1 and persisted_tids[0] != loop_thread_id
    assert len(progress_tids) == 1 and progress_tids[0] != loop_thread_id
    assert len(apply_tids) == 1 and apply_tids[0] == loop_thread_id


@pytest.mark.asyncio
async def test_slow_disk_probe_does_not_block_concurrent_health_request(
    monkeypatch: pytest.MonkeyPatch,
):
    """Simulated 1-second blocking disk probe must not stall concurrent lightweight requests."""
    admin_user = User(id=100, username="bench_admin", plex_id="100", role=Role.ADMIN)
    prev_overrides = dict(app.dependency_overrides)
    app.dependency_overrides[get_current_user] = lambda: admin_user

    def slow_disk_metrics():
        time.sleep(1.0)
        return []

    monkeypatch.setattr(status_router, "get_disk_metrics", slow_disk_metrics)
    monkeypatch.setattr(tautulli, "base_url", "")
    monkeypatch.setattr(tautulli, "api_key", "")

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            slow_task = asyncio.create_task(client.get("/api/status"))
            await asyncio.sleep(0.05)

            t0 = time.perf_counter()
            health_resp = await client.get("/api/health")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            status_resp = await slow_task
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(prev_overrides)

    assert health_resp.status_code == 200
    assert status_resp.status_code == 200
    assert elapsed_ms < 50.0, f"Concurrent /api/health took {elapsed_ms:.1f} ms (expected < 50 ms)"
