"""Shared in-memory outage-state tracking and bounded polling backoff helpers."""

from __future__ import annotations

import logging
from typing import Any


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
