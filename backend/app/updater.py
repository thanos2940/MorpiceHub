"""GitHub Releases auto-updater for MorpiceHub.

Polls the configured GitHub repository's Releases API using ETag conditional
requests (so 304 Not Modified responses do not consume GitHub's rate limit).
When a newer release is published, spawns the detached `scripts/apply_update.py`
worker to fetch, rebuild, stop this process, and restart cleanly.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app import __version__
from app.config import REPO_ROOT, settings
from app.integrations.base import build_timeout, get_http_client
from app.integrations.discord import discord
from app.redaction import redact_secrets

log = logging.getLogger(__name__)

_MIN_CHECK_INTERVAL = 60
_STARTUP_DELAY_SECONDS = 30
_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$", re.IGNORECASE)


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat()


def parse_version(raw: str | None) -> tuple[int, int, int] | None:
    """Parse a semantic version string (e.g. 'v0.2.1', '1.4') into a 3-tuple."""
    if not raw:
        return None
    match = _SEMVER_RE.match(raw.strip())
    if not match:
        return None
    major = int(match.group(1))
    minor = int(match.group(2))
    patch = int(match.group(3) or 0)
    return (major, minor, patch)


def is_newer_release(
    *,
    latest_tag: str,
    current_version: str,
    last_applied_tag: str | None = None,
    head_commit: str | None = None,
    tag_commit: str | None = None,
) -> bool:
    """Determine whether `latest_tag` should trigger an update.

    Prevents infinite restart loops by ignoring `last_applied_tag` even if
    `__version__` was not bumped in the release.
    """
    tag = (latest_tag or "").strip()
    if not tag:
        return False
    if last_applied_tag and tag == last_applied_tag.strip():
        return False

    latest_ver = parse_version(tag)
    current_ver = parse_version(current_version)

    if latest_ver is not None and current_ver is not None:
        if latest_ver > current_ver:
            return True
        if latest_ver < current_ver:
            return False
        # Equal numeric version: only update if the tag points to a different commit.
        return bool(tag_commit and head_commit and tag_commit != head_commit)

    # Ignore non-semver release tags (e.g. "Public") when running a semver build.
    if current_ver is not None and latest_ver is None:
        return False

    # Non-semver fallback when current_version itself is not semver.
    if tag_commit and head_commit:
        return tag_commit != head_commit
    return tag.lstrip("vV") != (current_version or "").lstrip("vV")


def _state_file() -> Path:
    return settings.data_dir / "updater_state.json"


def _lock_file() -> Path:
    return settings.data_dir / "updater.lock"


def _load_persisted_state() -> dict[str, Any]:
    path = _state_file()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            res = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
                capture_output=True,
                text=True,
                timeout=5,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return str(pid) in (res.stdout or "")
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _is_update_in_progress() -> bool:
    path = _lock_file()
    if not path.is_file():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        pid = int(data.get("pid", 0))
    except (OSError, ValueError, TypeError):
        return False
    if _is_pid_alive(pid):
        return True
    # Stale lock left behind by a crashed worker.
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
    return False


def _run_git(args: list[str], timeout: int = 15) -> tuple[int, str]:
    try:
        res = subprocess.run(
            ["git", *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return res.returncode, (res.stdout or "").strip()
    except Exception:
        return 1, ""


def _get_git_info(tag: str | None = None) -> tuple[str | None, bool, str | None]:
    """Return `(head_commit, dirty_tracked_files, tag_commit)`."""
    rc_head, head = _run_git(["rev-parse", "HEAD"])
    head_commit = head if rc_head == 0 and head else None

    rc_status, status_out = _run_git(["status", "--porcelain", "--untracked-files=no"])
    dirty = rc_status == 0 and bool(status_out)

    tag_commit: str | None = None
    if tag:
        rc_tag, resolved = _run_git(["rev-list", "-n", "1", f"refs/tags/{tag}"])
        if rc_tag == 0 and resolved:
            tag_commit = resolved

    return head_commit, dirty, tag_commit


@dataclass
class UpdaterState:
    current_version: str = __version__
    head_commit: str | None = None
    repo: str = ""
    auto_update_enabled: bool = True
    latest_tag: str | None = None
    latest_name: str | None = None
    latest_url: str | None = None
    latest_published_at: str | None = None
    latest_commit: str | None = None
    update_available: bool = False
    updating: bool = False
    dirty_working_tree: bool = False
    last_checked_at: str | None = None
    last_applied_tag: str | None = None
    last_updated_at: str | None = None
    last_error: str | None = None
    _etag: str | None = None

    def to_public_dict(self) -> dict[str, Any]:
        raw = asdict(self)
        raw.pop("_etag", None)
        return raw


_state = UpdaterState(repo=settings.auto_update_repo, auto_update_enabled=settings.auto_update_enabled)
_check_lock = asyncio.Lock()
_trigger_lock = asyncio.Lock()


def _read_local_status() -> tuple[dict[str, Any], bool]:
    """Read persisted updater state and lock/process status without mutating `_state`."""
    return _load_persisted_state(), _is_update_in_progress()


def _apply_status_snapshot(persisted: dict[str, Any], updating: bool) -> dict[str, Any]:
    """Apply locally read updater status onto shared `_state` on the caller thread."""
    _state.current_version = __version__
    _state.repo = settings.auto_update_repo
    _state.auto_update_enabled = settings.auto_update_enabled
    _state.updating = updating
    if persisted.get("last_applied_tag"):
        _state.last_applied_tag = persisted["last_applied_tag"]
    if persisted.get("last_updated_at"):
        _state.last_updated_at = persisted["last_updated_at"]
    if persisted.get("last_error") and not _state.last_error:
        _state.last_error = persisted["last_error"]
    return _state.to_public_dict()


def get_status() -> dict[str, Any]:
    """Return a snapshot of the current auto-updater state."""
    persisted, updating = _read_local_status()
    return _apply_status_snapshot(persisted, updating)


async def get_status_async() -> dict[str, Any]:
    """Return a snapshot of the current auto-updater state off the event loop."""
    persisted, updating = await asyncio.to_thread(_read_local_status)
    return _apply_status_snapshot(persisted, updating)


async def check_for_update(*, bypass_etag: bool = False) -> dict[str, Any]:
    """Query GitHub Releases for the latest release and refresh local state."""
    async with _check_lock:
        repo = (settings.auto_update_repo or "").strip().strip("/")
        persisted, updating = await asyncio.to_thread(_read_local_status)
        _state.repo = repo
        _state.auto_update_enabled = settings.auto_update_enabled
        _state.current_version = __version__
        _state.updating = updating
        _state.last_applied_tag = persisted.get("last_applied_tag")
        _state.last_updated_at = persisted.get("last_updated_at")

        if not repo or "/" not in repo:
            _state.last_error = "AUTO_UPDATE_REPO is not configured (expected 'owner/repo')."
            return _state.to_public_dict()

        if settings.auto_update_include_prereleases:
            url = f"https://api.github.com/repos/{repo}/releases?per_page=1"
        else:
            url = f"https://api.github.com/repos/{repo}/releases/latest"

        headers: dict[str, str] = {
            "Accept": "application/vnd.github+json",
            "User-Agent": f"MorpiceHub/{__version__}",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if settings.auto_update_token:
            headers["Authorization"] = f"Bearer {settings.auto_update_token.strip()}"
        if _state._etag and not bypass_etag:
            headers["If-None-Match"] = _state._etag

        client = await get_http_client()
        try:
            resp = await client.get(url, headers=headers, timeout=build_timeout(15.0))
        except Exception as exc:  # noqa: BLE001
            safe_exc = redact_secrets(str(exc))
            _state.last_checked_at = _utcnow_iso()
            _state.last_error = f"GitHub request failed: {safe_exc}"
            log.warning("Auto-update check failed: %s", safe_exc)
            return _state.to_public_dict()

        _state.last_checked_at = _utcnow_iso()

        if resp.status_code == 304:
            # Unchanged since last check; refresh local git state only.
            head, dirty, tag_commit = await asyncio.to_thread(_get_git_info, _state.latest_tag)
            _state.head_commit = head
            _state.dirty_working_tree = dirty
            _state.update_available = bool(
                _state.latest_tag
                and is_newer_release(
                    latest_tag=_state.latest_tag,
                    current_version=__version__,
                    last_applied_tag=_state.last_applied_tag,
                    head_commit=head,
                    tag_commit=tag_commit or _state.latest_commit,
                )
            )
            _state.last_error = persisted.get("last_error")
            return _state.to_public_dict()

        if resp.status_code == 404:
            # Repository has no published releases yet.
            head, dirty, _ = await asyncio.to_thread(_get_git_info, None)
            _state.head_commit = head
            _state.dirty_working_tree = dirty
            _state.latest_tag = None
            _state.update_available = False
            _state.last_error = None
            return _state.to_public_dict()

        if resp.status_code >= 400:
            _state.last_error = f"GitHub API returned HTTP {resp.status_code}"
            log.warning("Auto-update check returned HTTP %s for %s", resp.status_code, repo)
            return _state.to_public_dict()

        try:
            payload = resp.json()
        except ValueError as exc:
            _state.last_error = f"Invalid JSON from GitHub API: {exc}"
            return _state.to_public_dict()

        if isinstance(payload, list):
            # Prerelease endpoint returns a list; ignore drafts.
            release = next((r for r in payload if isinstance(r, dict) and not r.get("draft")), None)
        elif isinstance(payload, dict):
            release = None if payload.get("draft") else payload
        else:
            release = None

        if not release or not release.get("tag_name"):
            head, dirty, _ = await asyncio.to_thread(_get_git_info, None)
            _state.head_commit = head
            _state.dirty_working_tree = dirty
            _state.latest_tag = None
            _state.update_available = False
            _state.last_error = None
            return _state.to_public_dict()

        etag = resp.headers.get("ETag")
        if etag:
            _state._etag = etag

        tag_name = str(release["tag_name"]).strip()
        target_commit = str(release.get("target_commitish") or "").strip()
        # Only treat target_commitish as a commit SHA if it looks like a 40-char hex hash.
        release_sha = target_commit if re.fullmatch(r"[0-9a-fA-F]{40}", target_commit) else None

        head, dirty, local_tag_sha = await asyncio.to_thread(_get_git_info, tag_name)
        _state.head_commit = head
        _state.dirty_working_tree = dirty
        _state.latest_tag = tag_name
        _state.latest_name = str(release.get("name") or tag_name)
        _state.latest_url = str(release.get("html_url") or "")
        _state.latest_published_at = release.get("published_at")
        _state.latest_commit = local_tag_sha or release_sha
        _state.last_error = persisted.get("last_error")
        _state.update_available = is_newer_release(
            latest_tag=tag_name,
            current_version=__version__,
            last_applied_tag=_state.last_applied_tag,
            head_commit=head,
            tag_commit=_state.latest_commit,
        )
        return _state.to_public_dict()


def _build_restart_command() -> list[str]:
    """Reconstruct the command to relaunch this server if not under Task Scheduler."""
    if sys.argv and sys.argv[0].endswith("uvicorn"):
        return [sys.executable, *sys.argv]
    return [
        sys.executable,
        "-m",
        "uvicorn",
        "app.main:app",
        "--app-dir",
        str(REPO_ROOT / "backend"),
        "--host",
        settings.host,
        "--port",
        str(settings.port),
    ]


async def trigger_update(*, tag: str | None = None, force: bool = False) -> dict[str, Any]:
    """Spawn the detached `scripts/apply_update.py` worker to update & restart."""
    async with _trigger_lock:
        if await asyncio.to_thread(_is_update_in_progress):
            return {"started": False, "reason": "An update is already in progress."}

        target_tag = (tag or _state.latest_tag or "").strip()
        if not target_tag:
            status_data = await check_for_update(bypass_etag=True)
            target_tag = (status_data.get("latest_tag") or "").strip()
            if not target_tag:
                return {"started": False, "reason": "No GitHub release found to install."}

        if not force and not _state.update_available:
            return {
                "started": False,
                "reason": f"Already up to date (current {__version__}, latest {target_tag}).",
            }

        _, dirty, _ = await asyncio.to_thread(_get_git_info, target_tag)
        _state.dirty_working_tree = dirty
        if dirty:
            msg = "Skipped update: local repository has uncommitted tracked changes."
            _state.last_error = msg
            log.warning("%s", msg)
            return {"started": False, "reason": msg}

        worker_script = REPO_ROOT / "scripts" / "apply_update.py"
        if not await asyncio.to_thread(worker_script.is_file):
            msg = f"Update worker script missing: {worker_script}"
            _state.last_error = msg
            log.error("%s", msg)
            return {"started": False, "reason": msg}

        restart_cmd = _build_restart_command()
        cmd = [
            sys.executable,
            str(worker_script),
            "--repo-root",
            str(REPO_ROOT),
            "--tag",
            target_tag,
            "--pid",
            str(os.getpid()),
            "--task-name",
            settings.auto_update_task_name,
            "--state-file",
            str(_state_file()),
            "--lock-file",
            str(_lock_file()),
            "--log-file",
            str(REPO_ROOT / "logs" / "updater.log"),
            "--restart-cmd",
            json.dumps(restart_cmd),
        ]

        log.info("Launching detached auto-updater for release %s (pid=%s)", target_tag, os.getpid())

        # Notify Discord before restarting (best-effort, never blocks the update).
        if discord.configured:
            try:
                await discord.send_watchdog_alert(
                    title="MorpiceHub Auto-Update",
                    description=(
                        f"Updating **MorpiceHub** from `{__version__}` to `{target_tag}` "
                        "and restarting shortly."
                    ),
                    severity="ok",
                )
            except Exception:  # noqa: BLE001
                pass

        popen_kwargs: dict[str, Any] = {
            "cwd": str(REPO_ROOT),
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if os.name == "nt":
            detached = getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            popen_kwargs["creationflags"] = detached | new_group | no_window
        else:
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(cmd, **popen_kwargs)
        _state.updating = True
        _state.last_error = None
        return {
            "started": True,
            "tag": target_tag,
            "worker_pid": proc.pid,
            "message": f"Update to {target_tag} started; server will restart shortly.",
        }


async def auto_update_loop() -> None:
    """Background task that checks for new GitHub releases and applies them."""
    if not settings.auto_update_enabled:
        log.info("Auto-updater disabled via AUTO_UPDATE_ENABLED=false")
        return

    interval = max(_MIN_CHECK_INTERVAL, int(settings.auto_update_check_interval))
    log.info(
        "Auto-updater active for %s (interval=%ds, prereleases=%s)",
        settings.auto_update_repo,
        interval,
        settings.auto_update_include_prereleases,
    )

    try:
        await asyncio.sleep(_STARTUP_DELAY_SECONDS)
        while True:
            try:
                status_data = await check_for_update()
                if (
                    settings.auto_update_enabled
                    and status_data.get("update_available")
                    and not status_data.get("updating")
                    and not status_data.get("dirty_working_tree")
                ):
                    log.info(
                        "New GitHub release detected: %s (current %s) — starting auto-update",
                        status_data.get("latest_tag"),
                        __version__,
                    )
                    result = await trigger_update(tag=status_data.get("latest_tag"))
                    if result.get("started"):
                        # Worker will stop this process shortly; avoid re-triggering.
                        await asyncio.sleep(interval)
                        continue
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("Auto-updater loop iteration failed: %s", exc)

            await asyncio.sleep(interval)
    except asyncio.CancelledError:
        return
