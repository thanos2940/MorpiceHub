"""Tests for GitHub Releases auto-updater and detached apply_update worker."""

from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path
from unittest.mock import MagicMock, patch

import httpx
import pytest
import respx

from app import updater
from app.config import REPO_ROOT


def _load_apply_update_module():
    script_path = REPO_ROOT / "scripts" / "apply_update.py"
    spec = importlib.util.spec_from_file_location("apply_update", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(autouse=True)
def reset_updater_state():
    updater._state = updater.UpdaterState(repo="thanos2940/MorpiceHub", auto_update_enabled=False)
    state_file = updater._state_file()
    lock_file = updater._lock_file()
    state_file.unlink(missing_ok=True)
    lock_file.unlink(missing_ok=True)
    yield
    state_file.unlink(missing_ok=True)
    lock_file.unlink(missing_ok=True)


# --- Version parsing & comparison -------------------------------------------


def test_parse_version_variants():
    assert updater.parse_version("v0.2.0") == (0, 2, 0)
    assert updater.parse_version("1.10.3") == (1, 10, 3)
    assert updater.parse_version("v2.5") == (2, 5, 0)
    assert updater.parse_version("v1.0.0-rc.1") == (1, 0, 0)
    assert updater.parse_version("release-2026") is None
    assert updater.parse_version("") is None


def test_is_newer_release_logic():
    # Newer semver triggers update
    assert updater.is_newer_release(latest_tag="v0.2.0", current_version="0.1.0") is True
    assert updater.is_newer_release(latest_tag="v0.10.0", current_version="0.2.0") is True

    # Older semver does not trigger update
    assert updater.is_newer_release(latest_tag="v0.0.9", current_version="0.1.0") is False

    # Same semver only triggers if tag points to a different commit
    assert (
        updater.is_newer_release(
            latest_tag="v0.1.0",
            current_version="0.1.0",
            head_commit="aaa",
            tag_commit="aaa",
        )
        is False
    )
    assert (
        updater.is_newer_release(
            latest_tag="v0.1.0",
            current_version="0.1.0",
            head_commit="aaa",
            tag_commit="bbb",
        )
        is True
    )

    # Already-applied tag never re-triggers (prevents infinite restart loops)
    assert (
        updater.is_newer_release(
            latest_tag="v0.2.0",
            current_version="0.1.0",
            last_applied_tag="v0.2.0",
        )
        is False
    )

    # Non-semver release tags (e.g. "Public") are ignored when running a semver build
    assert updater.is_newer_release(latest_tag="Public", current_version="0.2.0") is False
    assert (
        updater.is_newer_release(
            latest_tag="Public",
            current_version="0.2.0",
            head_commit="aaa",
            tag_commit="bbb",
        )
        is False
    )


def test_stop_process_windows_does_not_pass_tree_flag():
    mod = _load_apply_update_module()
    calls: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return MagicMock(returncode=0, stdout="", stderr="")

    with (
        patch.object(mod.os, "name", "nt"),
        patch.object(mod, "_is_pid_alive", return_value=True),
        patch.object(mod.subprocess, "run", side_effect=fake_run),
        patch.object(mod.time, "sleep"),
    ):
        mod._stop_process(12345, timeout_seconds=0.0)

    assert calls == [
        ["taskkill", "/PID", "12345"],
        ["taskkill", "/F", "/PID", "12345"],
    ]


# --- GitHub API polling -----------------------------------------------------


@pytest.mark.asyncio
async def test_check_for_update_detects_release_and_caches_etag():
    url = "https://api.github.com/repos/thanos2940/MorpiceHub/releases/latest"
    with (
        respx.mock(assert_all_called=True) as mock,
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
        # Pin the running version so the fixture's v0.2.0 stays "newer" across releases.
        patch.object(updater, "__version__", "0.1.0"),
    ):
        mock.get(url).mock(
            side_effect=[
                httpx.Response(
                    200,
                    headers={"ETag": '"etag-v020"'},
                    json={
                        "tag_name": "v0.2.0",
                        "name": "MorpiceHub 0.2.0",
                        "html_url": "https://github.com/thanos2940/MorpiceHub/releases/tag/v0.2.0",
                        "published_at": "2026-12-16T04:00:00Z",
                        "draft": False,
                    },
                ),
                httpx.Response(304),
            ]
        )

        first = await updater.check_for_update()
        assert first["latest_tag"] == "v0.2.0"
        assert first["update_available"] is True
        assert first["last_error"] is None
        assert updater._state._etag == '"etag-v020"'

        # Second call sends If-None-Match and handles 304 gracefully
        second = await updater.check_for_update()
        assert second["latest_tag"] == "v0.2.0"
        assert second["update_available"] is True
        assert mock.calls[1].request.headers.get("If-None-Match") == '"etag-v020"'


@pytest.mark.asyncio
async def test_check_for_update_handles_no_releases_404():
    url = "https://api.github.com/repos/thanos2940/MorpiceHub/releases/latest"
    with (
        respx.mock(assert_all_called=True) as mock,
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
    ):
        mock.get(url).mock(return_value=httpx.Response(404))
        result = await updater.check_for_update()
        assert result["latest_tag"] is None
        assert result["update_available"] is False
        assert result["last_error"] is None


@pytest.mark.asyncio
async def test_check_for_update_uses_structured_timeout_and_redacts_token(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    import logging

    from app.config import settings
    from app.integrations.base import DEFAULT_CONNECT_TIMEOUT

    secret_token = "ghp_super_secret_auto_update_token_12345"
    monkeypatch.setattr(settings, "auto_update_token", secret_token)

    recorded_timeouts: list[object] = []

    class _FailingClient:
        async def get(self, _url: str, **kwargs) -> httpx.Response:
            recorded_timeouts.append(kwargs.get("timeout"))
            raise httpx.ConnectError(
                f"Connection failed with Authorization: Bearer {secret_token} raw={secret_token}"
            )

    async def fake_get_client():
        return _FailingClient()

    monkeypatch.setattr(updater, "get_http_client", fake_get_client)

    with caplog.at_level(logging.WARNING, logger="app.updater"):
        result = await updater.check_for_update()

    assert len(recorded_timeouts) == 1
    timeout = recorded_timeouts[0]
    assert isinstance(timeout, httpx.Timeout)
    assert timeout.read == 15.0
    assert timeout.connect == DEFAULT_CONNECT_TIMEOUT

    assert result["last_error"] is not None
    assert secret_token not in result["last_error"]
    assert "[redacted]" in result["last_error"]
    assert secret_token not in (updater._state.last_error or "")
    assert secret_token not in caplog.text
    assert "[redacted]" in caplog.text


@pytest.mark.asyncio
async def test_trigger_update_blocks_on_dirty_tree_and_spawns_when_clean():
    updater._state.latest_tag = "v0.2.0"
    updater._state.update_available = True

    # Dirty working tree should refuse to update
    with patch.object(updater, "_get_git_info", return_value=("1111" * 10, True, None)):
        res = await updater.trigger_update()
        assert res["started"] is False
        assert "uncommitted" in res["reason"].lower()

    # Clean working tree should spawn detached apply_update.py
    fake_proc = MagicMock(pid=98765)
    with (
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
        patch.object(updater.subprocess, "Popen", return_value=fake_proc) as popen_mock,
    ):
        res = await updater.trigger_update()
        assert res["started"] is True
        assert res["tag"] == "v0.2.0"
        assert res["worker_pid"] == 98765
        cmd = popen_mock.call_args[0][0]
        assert any("apply_update.py" in str(arg) for arg in cmd)
        assert "--tag" in cmd and "v0.2.0" in cmd


# --- Admin API endpoints ----------------------------------------------------


def test_admin_update_endpoints_forbid_viewer(as_viewer):
    assert as_viewer.get("/api/admin/update/status").status_code == 403
    assert as_viewer.post("/api/admin/update/check").status_code == 403
    assert as_viewer.post("/api/admin/update/apply").status_code == 403


def test_admin_update_endpoints_allow_owner(as_owner):
    resp = as_owner.get("/api/admin/update/status")
    assert resp.status_code == 200
    body = resp.json()
    assert "current_version" in body
    assert "update_available" in body


def test_admin_update_check_endpoint(as_owner):
    url = "https://api.github.com/repos/thanos2940/MorpiceHub/releases/latest"
    with (
        respx.mock(assert_all_called=True) as mock,
        patch.object(updater, "_get_git_info", return_value=("1111" * 10, False, None)),
    ):
        mock.get(url).mock(
            return_value=httpx.Response(
                200,
                json={"tag_name": "v0.3.0", "name": "v0.3.0", "html_url": "https://example.com"},
            )
        )
        resp = as_owner.post("/api/admin/update/check")
        assert resp.status_code == 200
        assert resp.json()["latest_tag"] == "v0.3.0"
        assert resp.json()["update_available"] is True


# --- Detached worker (scripts/apply_update.py) ------------------------------


def test_classify_changed_files():
    mod = _load_apply_update_module()

    backend_only = mod.classify_changed_files(["backend/app/main.py"], dist_exists=True)
    assert backend_only == {
        "needs_pip": False,
        "needs_npm_install": False,
        "needs_frontend_build": False,
    }

    deps_and_ui = mod.classify_changed_files(
        ["backend/pyproject.toml", "frontend/package.json", "frontend/src/App.tsx"],
        dist_exists=True,
    )
    assert deps_and_ui == {
        "needs_pip": True,
        "needs_npm_install": True,
        "needs_frontend_build": True,
    }

    missing_dist = mod.classify_changed_files(["README.md"], dist_exists=False)
    assert missing_dist["needs_frontend_build"] is True


def _git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def _init_test_repos(tmp_path: Path) -> tuple[Path, Path, str, str]:
    """Create a local bare origin + working clone with v0.1.0 and v0.2.0 tags."""
    origin = tmp_path / "origin.git"
    work = tmp_path / "work"
    origin.mkdir()
    _git(origin, "init", "--bare")

    _git(tmp_path, "clone", str(origin), str(work))
    _git(work, "config", "user.email", "test@example.com")
    _git(work, "config", "user.name", "Test")
    _git(work, "checkout", "-b", "main")

    (work / "backend" / "app").mkdir(parents=True)
    (work / "frontend" / "dist").mkdir(parents=True)
    (work / "backend" / "app" / "__init__.py").write_text('__version__ = "0.1.0"\n', encoding="utf-8")
    (work / "frontend" / "dist" / "index.html").write_text("<html>v1</html>", encoding="utf-8")
    _git(work, "add", ".")
    _git(work, "commit", "-m", "v0.1.0")
    sha_v1 = _git(work, "rev-parse", "HEAD")
    _git(work, "tag", "v0.1.0")
    _git(work, "push", "-u", "origin", "main", "--tags")

    # Create v0.2.0 in a separate clone and push to origin
    pusher = tmp_path / "pusher"
    _git(tmp_path, "clone", "-b", "main", str(origin), str(pusher))
    _git(pusher, "config", "user.email", "test@example.com")
    _git(pusher, "config", "user.name", "Test")
    (pusher / "backend" / "app" / "__init__.py").write_text('__version__ = "0.2.0"\n', encoding="utf-8")
    (pusher / "frontend" / "src").mkdir(parents=True)
    (pusher / "frontend" / "src" / "App.tsx").write_text("export const v = 2;\n", encoding="utf-8")
    _git(pusher, "add", ".")
    _git(pusher, "commit", "-m", "v0.2.0")
    sha_v2 = _git(pusher, "rev-parse", "HEAD")
    _git(pusher, "tag", "v0.2.0")
    _git(pusher, "push", "origin", "main", "--tags")

    return origin, work, sha_v1, sha_v2


def test_apply_update_fast_forwards_persists_state_and_restarts(tmp_path: Path):
    mod = _load_apply_update_module()
    _, work, _, sha_v2 = _init_test_repos(tmp_path)
    state_file = tmp_path / "data" / "updater_state.json"
    lock_file = tmp_path / "data" / "updater.lock"

    with (
        patch.object(mod, "_build_frontend", return_value=(True, None)) as build_mock,
        patch.object(mod, "is_scheduled_task_running", return_value=True),
        patch.object(mod, "_stop_process") as stop_mock,
        patch.object(mod, "_restart_server", return_value=True) as restart_mock,
    ):
        rc = mod.apply_update(
            repo_root=work,
            tag="v0.2.0",
            server_pid=12345,
            task_name="MorpiceHub",
            state_file=state_file,
            lock_file=lock_file,
            restart_cmd=["python", "-m", "uvicorn"],
        )

    assert rc == 0
    assert _git(work, "rev-parse", "HEAD") == sha_v2
    assert build_mock.called
    stop_mock.assert_called_once_with(12345)
    restart_mock.assert_called_once()
    assert not lock_file.exists()

    saved = json.loads(state_file.read_text(encoding="utf-8"))
    assert saved["last_applied_tag"] == "v0.2.0"
    assert saved["last_applied_commit"] == sha_v2
    assert saved["last_error"] is None


def test_apply_update_rolls_back_on_frontend_build_failure(tmp_path: Path):
    mod = _load_apply_update_module()
    _, work, sha_v1, _ = _init_test_repos(tmp_path)
    state_file = tmp_path / "data" / "updater_state.json"
    lock_file = tmp_path / "data" / "updater.lock"

    with (
        patch.object(mod, "_build_frontend", return_value=(False, "vite build exploded")),
        patch.object(mod, "_stop_process") as stop_mock,
        patch.object(mod, "_restart_server") as restart_mock,
    ):
        rc = mod.apply_update(
            repo_root=work,
            tag="v0.2.0",
            server_pid=12345,
            task_name="MorpiceHub",
            state_file=state_file,
            lock_file=lock_file,
            restart_cmd=["python", "-m", "uvicorn"],
        )

    assert rc == 1
    # Rolled back to v0.1.0 without stopping or restarting the live server
    assert _git(work, "rev-parse", "HEAD") == sha_v1
    stop_mock.assert_not_called()
    restart_mock.assert_not_called()

    saved = json.loads(state_file.read_text(encoding="utf-8"))
    assert "vite build exploded" in saved["last_error"]
