"""Detached self-update & restart worker for MorpiceHub.

Spawned by `backend/app/updater.py` in a detached process so it survives when
the running uvicorn server stops. Uses only the Python standard library.

Workflow:
  1. Acquire lock file (`data/updater.lock`).
  2. `git fetch --tags --force origin` and verify the target tag exists.
  3. Abort safely if tracked files have uncommitted local modifications.
  4. Inspect changed files between HEAD and the target tag.
  5. Checkout the target tag (fast-forwarding the current branch when possible).
  6. Rebuild the frontend while the old server is still serving traffic; if the
     build fails, roll back git and exit without taking the server down.
  7. Detect whether MorpiceHub is running under Windows Task Scheduler.
  8. Stop the old server process and wait for it to exit.
  9. Run `pip install -e backend` if backend dependencies changed (with rollback
     on failure).
 10. Save `last_applied_tag` in `data/updater_state.json` and restart the server
     via Task Scheduler or the original command line.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import signal
import subprocess
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

log = logging.getLogger("morpicehub.updater")


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat()


def _no_window_flags() -> int:
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def _run(
    cmd: list[str],
    *,
    cwd: Path,
    timeout: int = 300,
) -> subprocess.CompletedProcess[str]:
    log.info("Running: %s (cwd=%s)", " ".join(cmd), cwd)
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
        creationflags=_no_window_flags(),
    )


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
                creationflags=_no_window_flags(),
            )
            return str(pid) in (res.stdout or "")
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def classify_changed_files(changed_files: list[str], *, dist_exists: bool) -> dict[str, bool]:
    """Determine which build/install steps are needed based on changed paths."""
    normalized = [p.replace("\\", "/").strip() for p in changed_files if p.strip()]
    needs_pip = any(
        p in ("backend/pyproject.toml", "backend/uv.lock", "backend/requirements.txt")
        for p in normalized
    )
    needs_npm_install = any(
        p in ("frontend/package.json", "frontend/package-lock.json")
        for p in normalized
    )
    needs_frontend_build = (not dist_exists) or any(
        p.startswith("frontend/") and not p.startswith("frontend/dist/")
        for p in normalized
    )
    return {
        "needs_pip": needs_pip,
        "needs_npm_install": needs_npm_install,
        "needs_frontend_build": needs_frontend_build,
    }


def _write_state(state_file: Path, updates: dict[str, Any]) -> None:
    state_file.parent.mkdir(parents=True, exist_ok=True)
    current: dict[str, Any] = {}
    if state_file.is_file():
        try:
            parsed = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                current = parsed
        except (OSError, ValueError):
            current = {}
    current.update(updates)
    tmp = state_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(current, indent=2), encoding="utf-8")
    tmp.replace(state_file)


def _acquire_lock(lock_file: Path, tag: str) -> bool:
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    if lock_file.is_file():
        try:
            data = json.loads(lock_file.read_text(encoding="utf-8"))
            pid = int(data.get("pid", 0))
            if pid and pid != os.getpid() and _is_pid_alive(pid):
                log.warning("Another update worker (pid=%s) is already running.", pid)
                return False
        except (OSError, ValueError, TypeError):
            pass
    lock_file.write_text(
        json.dumps({"pid": os.getpid(), "tag": tag, "started_at": _utcnow_iso()}),
        encoding="utf-8",
    )
    return True


def _release_lock(lock_file: Path) -> None:
    try:
        lock_file.unlink(missing_ok=True)
    except OSError:
        pass


def is_scheduled_task_running(task_name: str) -> bool:
    """Check whether the named Windows Scheduled Task is currently Running."""
    if os.name != "nt" or not task_name:
        return False
    try:
        res = subprocess.run(
            ["schtasks", "/Query", "/TN", task_name, "/FO", "LIST"],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=_no_window_flags(),
        )
        if res.returncode != 0:
            return False
        for line in (res.stdout or "").splitlines():
            if line.lower().startswith("status:"):
                return "running" in line.lower()
    except Exception:
        return False
    return False


def _stop_process(pid: int, timeout_seconds: float = 15.0) -> None:
    if pid <= 0 or not _is_pid_alive(pid):
        return
    log.info("Stopping server process pid=%s", pid)
    if os.name == "nt":
        # Graceful terminate first, then force if it doesn't exit in time.
        subprocess.run(
            ["taskkill", "/PID", str(pid)],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=_no_window_flags(),
        )
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return

    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if not _is_pid_alive(pid):
            log.info("Server process pid=%s exited cleanly.", pid)
            return
        time.sleep(0.5)

    log.warning("Server process pid=%s did not exit within %.0fs; forcing termination.", pid, timeout_seconds)
    if os.name == "nt":
        # Omit /T so we don't kill this detached updater process (which was spawned by `pid`).
        subprocess.run(
            ["taskkill", "/F", "/PID", str(pid)],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=_no_window_flags(),
        )
    else:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    time.sleep(1.0)


def _restart_server(
    *,
    repo_root: Path,
    task_name: str,
    use_scheduled_task: bool,
    restart_cmd: list[str],
) -> bool:
    if use_scheduled_task and os.name == "nt" and task_name:
        log.info("Restarting Windows Scheduled Task '%s'", task_name)
        # Ensure Task Scheduler has registered the previous run as finished.
        time.sleep(1.5)
        res = subprocess.run(
            ["schtasks", "/Run", "/TN", task_name],
            capture_output=True,
            text=True,
            timeout=15,
            creationflags=_no_window_flags(),
        )
        if res.returncode == 0:
            log.info("Scheduled Task '%s' started successfully.", task_name)
            return True
        log.warning(
            "schtasks /Run failed (rc=%s): %s — falling back to direct relaunch.",
            res.returncode,
            (res.stderr or res.stdout or "").strip(),
        )

    if not restart_cmd:
        log.error("No restart command provided; cannot relaunch server.")
        return False

    log.info("Relaunching server directly: %s", " ".join(restart_cmd))
    popen_kwargs: dict[str, Any] = {
        "cwd": str(repo_root),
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

    subprocess.Popen(restart_cmd, **popen_kwargs)
    return True


def rollback_git(repo_root: Path, prev_branch: str | None, prev_sha: str) -> None:
    log.warning("Rolling back repository to %s (%s)", prev_branch or "detached", prev_sha)
    if prev_branch:
        _run(["git", "checkout", prev_branch], cwd=repo_root)
        _run(["git", "reset", "--hard", prev_sha], cwd=repo_root)
    else:
        _run(["git", "checkout", "--detach", prev_sha], cwd=repo_root)


def _checkout_release(repo_root: Path, tag: str, prev_branch: str | None) -> bool:
    """Move working tree to `tag`, fast-forwarding `prev_branch` if possible."""
    target_ref = f"refs/tags/{tag}"
    if prev_branch:
        ff = _run(["git", "merge", "--ff-only", target_ref], cwd=repo_root)
        if ff.returncode == 0:
            log.info("Fast-forwarded branch '%s' to %s.", prev_branch, tag)
            return True
        log.info("Could not fast-forward '%s' to %s; checking out tag directly.", prev_branch, tag)

    co = _run(["git", "checkout", "--detach", target_ref], cwd=repo_root)
    if co.returncode != 0:
        log.error("git checkout %s failed: %s", target_ref, (co.stderr or co.stdout).strip())
        return False
    return True


def _build_frontend(repo_root: Path, *, needs_npm_install: bool, needs_frontend_build: bool) -> tuple[bool, str | None]:
    frontend_dir = repo_root / "frontend"
    if not frontend_dir.is_dir():
        return True, None
    npm_exe = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm_exe:
        return False, "npm not found on PATH; cannot rebuild frontend."

    if needs_npm_install:
        install_cmd = [npm_exe, "ci"] if (frontend_dir / "package-lock.json").is_file() else [npm_exe, "install"]
        res = _run(install_cmd, cwd=frontend_dir, timeout=600)
        if res.returncode != 0:
            return False, f"npm install failed: {(res.stderr or res.stdout)[-500:]}"

    if needs_frontend_build:
        res = _run([npm_exe, "run", "build"], cwd=frontend_dir, timeout=600)
        if res.returncode != 0:
            return False, f"npm run build failed: {(res.stderr or res.stdout)[-500:]}"

    return True, None


def _install_backend_deps(repo_root: Path) -> tuple[bool, str | None]:
    venv_python = (
        repo_root / ".venv" / "Scripts" / "python.exe"
        if os.name == "nt"
        else repo_root / ".venv" / "bin" / "python"
    )
    python_exe = str(venv_python) if venv_python.is_file() else sys.executable
    res = _run([python_exe, "-m", "pip", "install", "-e", "backend"], cwd=repo_root, timeout=600)
    if res.returncode != 0:
        return False, f"pip install failed: {(res.stderr or res.stdout)[-500:]}"
    return True, None


def apply_update(
    *,
    repo_root: Path,
    tag: str,
    server_pid: int,
    task_name: str,
    state_file: Path,
    lock_file: Path,
    restart_cmd: list[str],
) -> int:
    if not _acquire_lock(lock_file, tag):
        return 1

    try:
        log.info("=== Starting MorpiceHub update to %s ===", tag)

        # 1. Verify clean tracked working tree.
        status_res = _run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=repo_root)
        if status_res.returncode != 0:
            err = f"git status failed: {(status_res.stderr or status_res.stdout).strip()}"
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1
        if status_res.stdout.strip():
            err = "Aborted update: uncommitted local changes in tracked files."
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1

        # 2. Record current position for rollback.
        head_res = _run(["git", "rev-parse", "HEAD"], cwd=repo_root)
        if head_res.returncode != 0 or not head_res.stdout.strip():
            err = "Could not resolve current HEAD commit."
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1
        prev_sha = head_res.stdout.strip()

        branch_res = _run(["git", "symbolic-ref", "--short", "HEAD"], cwd=repo_root)
        prev_branch = branch_res.stdout.strip() if branch_res.returncode == 0 else None

        # 3. Fetch tags from origin.
        fetch_res = _run(["git", "fetch", "--tags", "--force", "origin"], cwd=repo_root, timeout=120)
        if fetch_res.returncode != 0:
            err = f"git fetch failed: {(fetch_res.stderr or fetch_res.stdout).strip()}"
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1

        target_sha_res = _run(["git", "rev-list", "-n", "1", f"refs/tags/{tag}"], cwd=repo_root)
        if target_sha_res.returncode != 0 or not target_sha_res.stdout.strip():
            err = f"Release tag '{tag}' was not found on origin."
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1
        target_sha = target_sha_res.stdout.strip()

        # 4. Determine what changed.
        diff_res = _run(["git", "diff", "--name-only", prev_sha, target_sha], cwd=repo_root)
        changed = diff_res.stdout.splitlines() if diff_res.returncode == 0 else []
        dist_exists = (repo_root / "frontend" / "dist" / "index.html").is_file()
        steps = classify_changed_files(changed, dist_exists=dist_exists)
        log.info("Update plan for %s (%s -> %s): %s", tag, prev_sha[:8], target_sha[:8], steps)

        # 5. Checkout the new release.
        if not _checkout_release(repo_root, tag, prev_branch):
            err = f"Failed to checkout release tag '{tag}'."
            _write_state(state_file, {"last_error": err})
            return 1

        # 6. Build frontend BEFORE stopping the server (zero downtime & safe rollback).
        if steps["needs_npm_install"] or steps["needs_frontend_build"]:
            ok, err = _build_frontend(
                repo_root,
                needs_npm_install=steps["needs_npm_install"],
                needs_frontend_build=steps["needs_frontend_build"],
            )
            if not ok:
                log.error("Frontend build failed: %s", err)
                rollback_git(repo_root, prev_branch, prev_sha)
                _write_state(state_file, {"last_error": err})
                return 1

        # 7. Check whether the server is managed by Windows Task Scheduler before stopping it.
        use_task = is_scheduled_task_running(task_name)
        log.info("Detected Task Scheduler managed=%s (task='%s')", use_task, task_name)

        # 8. Stop the running backend process.
        _stop_process(server_pid)

        # 9. Install backend dependencies while the old Python process is stopped.
        if steps["needs_pip"]:
            ok, err = _install_backend_deps(repo_root)
            if not ok:
                log.error("Backend dependency install failed: %s", err)
                rollback_git(repo_root, prev_branch, prev_sha)
                _write_state(state_file, {"last_error": err})
                _restart_server(
                    repo_root=repo_root,
                    task_name=task_name,
                    use_scheduled_task=use_task,
                    restart_cmd=restart_cmd,
                )
                return 1

        # 10. Persist applied release state before restarting so the new server knows it's up to date.
        _write_state(
            state_file,
            {
                "last_applied_tag": tag,
                "last_applied_commit": target_sha,
                "last_updated_at": _utcnow_iso(),
                "last_error": None,
            },
        )

        # 11. Restart MorpiceHub.
        restarted = _restart_server(
            repo_root=repo_root,
            task_name=task_name,
            use_scheduled_task=use_task,
            restart_cmd=restart_cmd,
        )
        if not restarted:
            err = "Update applied, but automatic server restart failed."
            log.error(err)
            _write_state(state_file, {"last_error": err})
            return 1

        log.info("=== Successfully updated MorpiceHub to %s ===", tag)
        return 0
    finally:
        _release_lock(lock_file)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MorpiceHub detached auto-update worker")
    parser.add_argument("--repo-root", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--task-name", default="MorpiceHub")
    parser.add_argument("--state-file", required=True)
    parser.add_argument("--lock-file", required=True)
    parser.add_argument("--log-file", required=True)
    parser.add_argument("--restart-cmd", default="[]")
    args = parser.parse_args(argv)

    log_path = Path(args.log_file)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)-8s %(name)s: %(message)s",
        handlers=[logging.FileHandler(log_path, encoding="utf-8")],
    )

    try:
        restart_cmd = json.loads(args.restart_cmd)
        if not isinstance(restart_cmd, list):
            restart_cmd = []
    except ValueError:
        restart_cmd = []

    return apply_update(
        repo_root=Path(args.repo_root),
        tag=args.tag,
        server_pid=args.pid,
        task_name=args.task_name,
        state_file=Path(args.state_file),
        lock_file=Path(args.lock_file),
        restart_cmd=[str(x) for x in restart_cmd],
    )


if __name__ == "__main__":
    raise SystemExit(main())
