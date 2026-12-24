"""Shared in-memory outage-state tracking, bounded polling backoff, and fan-out batch helpers."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Generic, TypeVar

T = TypeVar("T")
R = TypeVar("R")


class OutageTracker:
    """Track per-key outage state and emit transition-only logs.

    - First failure for a key logs one ``WARNING`` and marks the key degraded.
    - Subsequent failures while degraded log at ``DEBUG``.
    - First success after degradation logs one ``INFO`` and clears the key.
    - ``clear()`` silently resets one or all keys (e.g. maintenance mode or test reset).
    """

    def __init__(self) -> None:
        self._in_outage: set[str] = set()

    def is_in_outage(self, key: str) -> bool:
        return key in self._in_outage

    def record_failure(
        self,
        key: str,
        logger: logging.Logger,
        message: str,
        *args: Any,
        repeat_message: str | None = None,
        repeat_args: tuple[Any, ...] | None = None,
    ) -> bool:
        """Record a failure for ``key``. Returns True on healthy -> outage transition."""
        if key not in self._in_outage:
            self._in_outage.add(key)
            logger.warning(message, *args)
            return True
        logger.debug(
            repeat_message if repeat_message is not None else message,
            *(repeat_args if repeat_args is not None else args),
        )
        return False

    def record_recovery(
        self,
        key: str,
        logger: logging.Logger,
        message: str,
        *args: Any,
    ) -> bool:
        """Record a healthy pass for ``key``. Returns True on outage -> healthy transition."""
        if key in self._in_outage:
            self._in_outage.discard(key)
            logger.info(message, *args)
            return True
        return False

    def clear(self, key: str | None = None) -> None:
        """Silently clear outage state for a single key, or all keys when ``key`` is None."""
        if key is None:
            self._in_outage.clear()
        else:
            self._in_outage.discard(key)


class AdaptiveBackoff:
    """Bounded exponential backoff state for async background polling loops.

    Starts at ``base_seconds``, grows by ``factor`` on each consecutive outage
    tick up to ``max_seconds``, and resets immediately via ``reset()`` after a
    healthy pass or maintenance skip.
    """

    def __init__(
        self,
        base_seconds: float,
        max_seconds: float,
        *,
        factor: float = 2.0,
    ) -> None:
        if base_seconds <= 0:
            raise ValueError("base_seconds must be positive")
        if max_seconds < base_seconds:
            raise ValueError("max_seconds must be >= base_seconds")
        if factor < 1.0:
            raise ValueError("factor must be >= 1.0")
        self.base_seconds = float(base_seconds)
        self.max_seconds = float(max_seconds)
        self.factor = float(factor)
        self.consecutive_failures: int = 0

    def current_delay(self, *, base_seconds: float | None = None) -> float:
        """Compute the current sleep delay without mutating state."""
        base = self.base_seconds if base_seconds is None else max(0.0, float(base_seconds))
        if self.consecutive_failures <= 0 or base <= 0:
            return base
        cap = max(self.max_seconds, base)
        delay = base
        for _ in range(min(self.consecutive_failures, 64)):
            delay *= self.factor
            if delay >= cap:
                return cap
        return min(cap, delay)

    def record_failure(self, *, base_seconds: float | None = None) -> float:
        """Record a consecutive outage tick and return the updated sleep delay."""
        self.consecutive_failures += 1
        return self.current_delay(base_seconds=base_seconds)

    def reset(self) -> None:
        """Reset backoff immediately after recovery or maintenance skip."""
        self.consecutive_failures = 0


async def run_adaptive_poll_loop(
    tick: Callable[[], Awaitable[Any]],
    *,
    get_base_interval: Callable[[], float],
    max_backoff_seconds: float,
    outages: OutageTracker,
    outage_key: str,
    logger: logging.Logger,
    is_degraded: Callable[[], bool],
    failure_message: str,
    repeat_failure_message: str,
    recovery_message: str,
    backoff_factor: float = 2.0,
    sleep: Callable[[float], Awaitable[Any]] | None = None,
) -> None:
    """Run an adaptive background polling loop with exponential backoff and outage logging.

    Sleeps before each ``tick()`` using ``AdaptiveBackoff`` driven by ``get_base_interval()``
    (evaluated on every iteration so live settings changes take effect). Propagates
    ``asyncio.CancelledError`` immediately without recording an outage.
    """
    backoff = AdaptiveBackoff(
        base_seconds=get_base_interval(),
        max_seconds=max_backoff_seconds,
        factor=backoff_factor,
    )
    while True:
        base_interval = get_base_interval()
        sleep_fn = asyncio.sleep if sleep is None else sleep
        await sleep_fn(backoff.current_delay(base_seconds=base_interval))
        try:
            await tick()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            outages.record_failure(
                outage_key,
                logger,
                failure_message,
                exc,
                repeat_message=repeat_failure_message,
            )
            backoff.record_failure(base_seconds=base_interval)
            continue

        outages.record_recovery(
            outage_key,
            logger,
            recovery_message,
        )
        if is_degraded():
            backoff.record_failure(base_seconds=base_interval)
        else:
            backoff.reset()


def _default_abort_exceptions() -> tuple[type[BaseException], ...]:
    """Lazily resolve default abort exceptions to avoid circular imports with integrations.base."""
    from app.integrations.base import CircuitBreakerOpenError, ServiceMaintenanceError

    return (CircuitBreakerOpenError, ServiceMaintenanceError)


@dataclass(frozen=True, slots=True)
class BatchItemOutcome(Generic[T, R]):
    """Outcome for a single item processed by ``run_bounded_batch``."""

    item: T
    value: R | None = None
    error: BaseException | None = None
    skipped: bool = False

    @property
    def ok(self) -> bool:
        return not self.skipped and self.error is None


@dataclass(slots=True)
class BatchOutcome(Generic[T, R]):
    """Structured result of ``run_bounded_batch``."""

    items: list[BatchItemOutcome[T, R]] = field(default_factory=list)
    aborted_by: BaseException | None = None
    skipped_count: int = 0

    @property
    def aborted(self) -> bool:
        return self.aborted_by is not None

    @property
    def values(self) -> list[R]:
        return [entry.value for entry in self.items if entry.ok]  # type: ignore[misc]

    @property
    def succeeded(self) -> list[BatchItemOutcome[T, R]]:
        return [entry for entry in self.items if entry.ok]

    @property
    def errors(self) -> list[BatchItemOutcome[T, R]]:
        """Non-abort per-item failures."""
        return [entry for entry in self.items if not entry.skipped and entry.error is not None]

    @property
    def has_errors(self) -> bool:
        return bool(self.errors)

    @property
    def clean(self) -> bool:
        return not self.aborted and not self.has_errors


async def run_bounded_batch(
    items: Iterable[T],
    worker: Callable[[T], Awaitable[R]],
    *,
    concurrency: int = 5,
    abort_exceptions: tuple[type[BaseException], ...] | None = None,
    abort_event: asyncio.Event | None = None,
    deadline: float | None = None,
) -> BatchOutcome[T, R]:
    """Run ``worker(item)`` concurrently with a semaphore limit and abort-on-unavailability.

    As soon as any item raises an exception in ``abort_exceptions`` (by default
    ``CircuitBreakerOpenError`` or ``ServiceMaintenanceError``), ``abort_event`` is set
    so pending items are skipped without invoking ``worker``. When ``deadline`` (a
    ``time.monotonic()`` timestamp) is provided and expires, pending items are likewise
    skipped so partial progress is preserved without exceeding the caller's budget.
    Non-abort exceptions are captured per item in ``BatchOutcome.errors``.
    """
    item_list = list(items)
    if not item_list:
        return BatchOutcome()

    abort_types = (
        _default_abort_exceptions()
        if abort_exceptions is None
        else tuple(abort_exceptions)
    )
    sem = asyncio.Semaphore(max(1, int(concurrency)))
    stop = abort_event if abort_event is not None else asyncio.Event()
    aborted_by: BaseException | None = None

    def _deadline_expired() -> bool:
        return deadline is not None and time.monotonic() >= deadline

    async def _run_one(item: T) -> BatchItemOutcome[T, R]:
        nonlocal aborted_by
        if stop.is_set() or _deadline_expired():
            return BatchItemOutcome(item=item, skipped=True)
        async with sem:
            if stop.is_set() or _deadline_expired():
                return BatchItemOutcome(item=item, skipped=True)
            try:
                value = await worker(item)
                return BatchItemOutcome(item=item, value=value)
            except abort_types as exc:
                if aborted_by is None:
                    aborted_by = exc
                stop.set()
                return BatchItemOutcome(item=item, skipped=True)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                return BatchItemOutcome(item=item, error=exc)

    outcomes = list(await asyncio.gather(*(_run_one(item) for item in item_list)))
    skipped_count = sum(1 for entry in outcomes if entry.skipped)
    return BatchOutcome(
        items=outcomes,
        aborted_by=aborted_by,
        skipped_count=skipped_count,
    )
