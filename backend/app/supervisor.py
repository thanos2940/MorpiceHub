"""Supervised background task runner with heartbeat and staleness tracking."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

log = logging.getLogger(__name__)


@dataclass
class TaskStatus:
    name: str
    interval_s: float
    timeout_s: float
    started_mono: float
    last_ok_mono: float | None = None
    last_ok_at: str | None = None
    last_error_at: str | None = None
    last_error: str | None = None
    consecutive_failures: int = 0
    runs: int = 0


class TaskHealthRegistry:
    """Tracks heartbeats, failures, and staleness for supervised background loops."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._tasks: dict[str, TaskStatus] = {}

    def register(self, name: str, *, interval_s: float, timeout_s: float) -> TaskStatus:
        status = TaskStatus(
            name=name,
            interval_s=max(0.01, float(interval_s)),
            timeout_s=max(0.01, float(timeout_s)),
            started_mono=self._clock(),
        )
        self._tasks[name] = status
        return status

    def ok(self, name: str) -> None:
        now = self._clock()
        status = self._tasks.get(name)
        if status is None:
            status = self.register(name, interval_s=60.0, timeout_s=60.0)
        status.last_ok_mono = now
        status.last_ok_at = datetime.now(UTC).isoformat()
        status.consecutive_failures = 0
        status.last_error = None
        status.runs += 1

    def failed(self, name: str, consecutive_failures: int, error: str | None = None) -> None:
        status = self._tasks.get(name)
        if status is None:
            status = self.register(name, interval_s=60.0, timeout_s=60.0)
        status.consecutive_failures = max(1, int(consecutive_failures))
        status.last_error_at = datetime.now(UTC).isoformat()
        status.last_error = (error or "unknown error")[:300]

    def is_stale(self, name: str, *, now: float | None = None) -> bool:
        status = self._tasks.get(name)
        if status is None:
            return False
        current = self._clock() if now is None else now
        ref = status.last_ok_mono if status.last_ok_mono is not None else status.started_mono
        return (current - ref) > (3.0 * status.interval_s)

    def snapshot(self, *, now: float | None = None) -> dict[str, dict[str, Any]]:
        current = self._clock() if now is None else now
        out: dict[str, dict[str, Any]] = {}
        for name, st in sorted(self._tasks.items()):
            ref = st.last_ok_mono if st.last_ok_mono is not None else st.started_mono
            age_s = max(0.0, current - ref)
            stale = age_s > (3.0 * st.interval_s)
            healthy = (not stale) and st.consecutive_failures == 0
            out[name] = {
                "healthy": healthy,
                "stale": stale,
                "consecutive_failures": st.consecutive_failures,
                "runs": st.runs,
                "interval_s": st.interval_s,
                "age_s": round(age_s, 2),
                "last_ok_at": st.last_ok_at,
                "last_error_at": st.last_error_at,
                "last_error": st.last_error,
            }
        return out

    def all_healthy(self, *, now: float | None = None) -> bool:
        snap = self.snapshot(now=now)
        return all(entry["healthy"] for entry in snap.values())

    def clear(self) -> None:
        self._tasks.clear()


task_health = TaskHealthRegistry()


def compute_backoff(failures: int, *, base: float = 5.0, maximum: float = 300.0) -> float:
    """Exponential backoff bounded by `maximum` seconds."""
    if failures <= 0:
        return 0.0
    return min(maximum, base * (2 ** min(failures - 1, 6)))


async def run_forever(
    name: str,
    tick: Callable[[], Awaitable[Any]],
    interval: float,
    timeout: float,
    health: TaskHealthRegistry = task_health,
    *,
    initial_delay: float = 0.0,
    backoff_base: float = 5.0,
    backoff_max: float = 300.0,
    sleep_fn: Callable[[float], Awaitable[Any]] = asyncio.sleep,
) -> None:
    """Run `tick()` forever with per-tick timeout, backoff, and health reporting.

    CancelledError is always propagated immediately so lifespan shutdown drains cleanly.
    """
    health.register(name, interval_s=interval, timeout_s=timeout)
    if initial_delay > 0:
        await sleep_fn(initial_delay)

    failures = 0
    while True:
        try:
            async with asyncio.timeout(timeout):
                await tick()
            failures = 0
            health.ok(name)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            failures += 1
            err_msg = f"{type(exc).__name__}: {exc}" if str(exc) else type(exc).__name__
            health.failed(name, failures, err_msg)
            log.exception("Background task %s failed (attempt %d)", name, failures)

        delay = (
            compute_backoff(failures, base=backoff_base, maximum=backoff_max)
            if failures
            else interval
        )
        await sleep_fn(delay)
