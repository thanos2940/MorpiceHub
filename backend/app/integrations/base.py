"""Shared HTTP plumbing for every upstream service.

One connection pool, bounded retries, per-call timeouts, and a TTL cache.

The cache is not an optimisation detail — it is load protection. A handful of
users asking "is it slow for everyone?" within the same few seconds would
otherwise each trigger a fresh Tautulli round-trip while the server is already
under strain. Live activity is cached briefly, library lookups longer, and
immutable metadata longest.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import hashlib
import http.cookiejar
import json
import logging
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Generic, Literal, Protocol, TypeVar, runtime_checkable

import httpx

from sqlmodel import Session, select

from app.config import settings
from app.redaction import redact_secrets
from app.redaction import sanitize_error_message as _sanitize_text
from app.resilience import OutageTracker

log = logging.getLogger(__name__)

# Cache TTLs in seconds, by data volatility.
TTL_LIVE = 10       # active sessions — must feel current
TTL_QUERY = 30      # library/queue lookups
TTL_METADATA = 300  # TMDB/TVDB metadata, user lists

# Structured timeout defaults and bounded retry settings.
# Defaults are sized so worst-case retries stay strictly under the frontend's
# 15s DEFAULT_TIMEOUT_MS window (e.g. 2x 6.0s + 0.3s = 12.3s for safe reads;
# 3x 3.0s + 0.9s = 9.9s for connect failures; 2x 3.0s + 0.9s + 6.0s = 12.9s).
DEFAULT_TIMEOUT = 6.0
DEFAULT_CONNECT_TIMEOUT = 3.0
# Short timeout for external diagnostic probes so slow external hosts never
# stall /api/status/integrations or /api/admin/overview.
EXTERNAL_PROBE_TIMEOUT = 4.0

SAFE_HTTP_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
CONNECT_RETRY_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout)
TRANSPORT_RETRY_ERRORS = (httpx.TransportError, httpx.TimeoutException)
SAFE_RETRY_ATTEMPTS = 2
CONNECT_RETRY_ATTEMPTS = 3
RETRY_BACKOFF_BASE = 0.3


def build_timeout(
    timeout: float | httpx.Timeout | None = None,
    *,
    connect: float = DEFAULT_CONNECT_TIMEOUT,
) -> httpx.Timeout:
    """Build a structured httpx.Timeout that preserves a bounded connect timeout.

    Passing a bare float to httpx overrides all timeout phases (including
    connect) with that value. This helper keeps connect bounded even when a
    caller requests a longer read timeout.
    """
    if isinstance(timeout, httpx.Timeout):
        return timeout
    effective = DEFAULT_TIMEOUT if timeout is None else float(timeout)
    effective_connect = min(float(connect), effective)
    return httpx.Timeout(effective, connect=effective_connect)


def _cap_timeout_to_remaining(
    base_timeout: httpx.Timeout,
    remaining: float,
) -> httpx.Timeout:
    """Cap every phase of an httpx.Timeout to the remaining deadline budget."""
    budget = max(0.001, float(remaining))

    def _cap(value: float | None) -> float:
        return budget if value is None else min(value, budget)

    return httpx.Timeout(
        connect=_cap(base_timeout.connect),
        read=_cap(base_timeout.read),
        write=_cap(base_timeout.write),
        pool=_cap(base_timeout.pool),
    )


_request_deadline_var: contextvars.ContextVar[float | None] = contextvars.ContextVar(
    "_request_deadline_var", default=None
)


def effective_request_deadline(deadline: float | None = None) -> float | None:
    """Return the tighter (earlier) of `deadline` and any active scoped deadline."""
    ctx_deadline = _request_deadline_var.get()
    if deadline is not None and ctx_deadline is not None:
        return min(deadline, ctx_deadline)
    return deadline if deadline is not None else ctx_deadline


@contextmanager
def scoped_request_deadline(seconds: float) -> Iterator[float]:
    """Scope a shared monotonic deadline in `_request_deadline_var`.

    Nested blocks keep the earlier (tighter) deadline so an inner operation can
    never extend an outer caller's budget.
    """
    existing = _request_deadline_var.get()
    candidate = time.monotonic() + float(seconds)
    if existing is not None and existing <= candidate:
        yield existing
        return
    token = _request_deadline_var.set(candidate)
    try:
        yield candidate
    finally:
        _request_deadline_var.reset(token)


class _CookielessJar(http.cookiejar.CookieJar):
    """CookieJar that never stores response cookies or sends jar cookies.

    The process-wide HTTP pool is shared across LAN services that often share a
    hostname on different ports. Disabling automatic cookie persistence prevents
    session cookies (such as qBittorrent's SID) from leaking across services or
    lingering after an explicit client-side session reset.
    """

    def extract_cookies(self, response: Any, request: Any) -> None:
        return None

    def set_cookie(self, cookie: Any) -> None:
        return None

    def add_cookie_header(self, request: Any) -> None:
        return None


_client: httpx.AsyncClient | None = None
_client_lock = asyncio.Lock()


def get_active_deadline() -> float | None:
    """Return the active monotonic request deadline, if one is scoped."""
    return _request_deadline_var.get()


def remaining_deadline(default: float | None = None) -> float | None:
    """Return remaining seconds until the active deadline, or `default` if unset."""
    deadline = _request_deadline_var.get()
    if deadline is None:
        return default
    return max(0.0, deadline - time.monotonic())


@contextmanager
def scoped_deadline(seconds: float) -> Iterator[float]:
    """Scope a shared monotonic deadline, tightening (never extending) any outer deadline."""
    proposed = time.monotonic() + max(0.01, float(seconds))
    existing = _request_deadline_var.get()
    effective = min(existing, proposed) if existing is not None else proposed
    token = _request_deadline_var.set(effective)
    try:
        yield effective
    finally:
        _request_deadline_var.reset(token)

# In-memory cache of persisted per-integration maintenance flags.
_maintenance_flags: dict[str, bool] = {}
_maintenance_loaded: bool = False
_maintenance_lock = threading.Lock()

# Diagnostics also show "key: value" pairs (headers, config dumps), which the
# query-string redaction in app.redaction does not cover.
_DIAG_SECRET_RE = re.compile(
    r"(?i)((?:api[_-]?key|apikey|token|x-plex-token|x-api-key|secret|password|passwd|pass|auth|sid)\s*[=:]\s*)([^\s&;,'\"\)\]]+)"
)
_SERVICE_PREFIX_RE = re.compile(r"^\[[a-z0-9_-]+\]\s*", re.IGNORECASE)


def sanitize_error_message(message: Any, *, max_length: int = 240) -> str:
    """Strip secrets, API keys, tokens, and excess noise from diagnostic errors.

    Builds on app.redaction (HTML stripping, query-string and configured-secret
    redaction, length bound) and also drops the "[service]" prefix, since
    diagnostics are already keyed by service.
    """
    text = str(message or "").strip()
    if not text:
        return "Unknown error"
    text = _SERVICE_PREFIX_RE.sub("", text)
    text = _DIAG_SECRET_RE.sub(r"\1[redacted]", text)
    text = _sanitize_text(text, max_length=max_length)
    return text or "Unknown error"


def reset_maintenance_state_cache() -> None:
    """Clear the in-memory maintenance flag cache (used by tests or reloads)."""
    global _maintenance_loaded
    with _maintenance_lock:
        _maintenance_flags.clear()
        _maintenance_loaded = False


def load_maintenance_state(session: Session | None = None) -> dict[str, bool]:
    """Load persisted integration maintenance flags from SQLite into memory."""
    global _maintenance_loaded
    from app.db import engine
    from app.models import IntegrationStateEntry

    with _maintenance_lock:
        try:
            if session is not None:
                rows = session.exec(select(IntegrationStateEntry)).all()
            else:
                with Session(engine) as db_session:
                    rows = db_session.exec(select(IntegrationStateEntry)).all()
            _maintenance_flags.clear()
            for row in rows:
                _maintenance_flags[row.service.strip().lower()] = bool(row.maintenance)
            _maintenance_loaded = True
        except Exception as exc:  # noqa: BLE001
            log.debug("Could not load integration maintenance state: %s", exc)
        return dict(_maintenance_flags)


def ensure_maintenance_state_loaded(session: Session | None = None) -> None:
    """Populate the in-memory maintenance cache once, reusing `session` if provided."""
    if not _maintenance_loaded:
        load_maintenance_state(session=session)


def is_service_in_maintenance(service: str) -> bool:
    """Return True if the named integration is currently paused in maintenance mode.

    Maintenance flags are preloaded during app lifespan startup via
    `load_maintenance_state()`. Avoids synchronous SQLite fallback on the
    running asyncio event loop once initialized.
    """
    if not _maintenance_loaded:
        try:
            asyncio.get_running_loop()
            in_loop = True
        except RuntimeError:
            in_loop = False
        if not in_loop:
            load_maintenance_state()
    return bool(_maintenance_flags.get((service or "").strip().lower(), False))


def set_service_maintenance(
    service: str,
    enabled: bool,
    *,
    user_id: int | None = None,
    session: Session | None = None,
) -> bool:
    """Persist the maintenance flag for `service` and return its previous value."""
    global _maintenance_loaded
    from app.db import engine
    from app.models import IntegrationStateEntry, utcnow

    key = (service or "").strip().lower()
    if not _maintenance_loaded:
        load_maintenance_state(session=session)
    previous = bool(_maintenance_flags.get(key, False))

    def _apply(db_session: Session) -> None:
        row = db_session.get(IntegrationStateEntry, key)
        if row is None:
            row = IntegrationStateEntry(
                service=key,
                maintenance=bool(enabled),
                updated_at=utcnow(),
                updated_by_user_id=user_id,
            )
        else:
            row.maintenance = bool(enabled)
            row.updated_at = utcnow()
            row.updated_by_user_id = user_id
        db_session.add(row)
        db_session.commit()

    if session is not None:
        _apply(session)
    else:
        with Session(engine) as db_session:
            _apply(db_session)

    _maintenance_flags[key] = bool(enabled)
    _maintenance_loaded = True
    return previous


async def get_http_client() -> httpx.AsyncClient:
    """Lazily create the process-wide client so connections are pooled."""
    global _client
    if _client is None or _client.is_closed:
        async with _client_lock:
            if _client is None or _client.is_closed:
                _client = httpx.AsyncClient(
                    timeout=build_timeout(),
                    limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
                    follow_redirects=True,
                    cookies=_CookielessJar(),
                )
    return _client


async def close_http_client() -> None:
    global _client
    if _client is not None and not _client.is_closed:
        try:
            await _client.aclose()
        except Exception:
            pass
    _client = None


_HTTP_STATUS_RE = re.compile(r"\bHTTP\s+(\d{3})\b", re.IGNORECASE)
_RETRY_IN_RE = re.compile(r"\bretry\s+in\s+(\d+)s\b", re.IGNORECASE)


def _format_breaker_open_public_message(service: str, retry_after: int) -> str:
    """Safe client-facing message when a service's circuit breaker is open."""
    retry_s = max(0, int(retry_after))
    if retry_s > 0:
        return f"[{service}] temporarily unavailable (retry in {retry_s}s)"
    return f"[{service}] temporarily unavailable; please retry shortly"


def _build_public_message(
    service: str,
    sanitized_message: str,
    status_code: int | None,
) -> str:
    """Derive a safe client-facing error message with no upstream body or URL."""
    lowered = sanitized_message.lower()
    if "maintenance" in lowered:
        return f"[{service}] in maintenance mode"
    if status_code is not None:
        return f"[{service}] HTTP {status_code}"
    if "circuit breaker open" in lowered:
        retry_match = _RETRY_IN_RE.search(sanitized_message)
        retry_s = int(retry_match.group(1)) if retry_match else 0
        return _format_breaker_open_public_message(service, retry_s)
    if "not configured" in lowered:
        return f"[{service}] not configured"
    if "timed out" in lowered or "timeout" in lowered:
        return f"[{service}] timed out"
    if any(tok in lowered for tok in ("unreachable", "connection", "connect", "refused")):
        return f"[{service}] unreachable"
    match = _HTTP_STATUS_RE.search(sanitized_message)
    if match:
        return f"[{service}] HTTP {match.group(1)}"
    if "not valid json" in lowered or "invalid json" in lowered:
        return f"[{service}] invalid response"
    return f"[{service}] request failed"


def format_transport_error(exc: BaseException, *, prefix: str | None = None) -> str:
    """Format a transport/timeout exception with redacted detail."""
    category = "timed out" if isinstance(exc, httpx.TimeoutException) else "unreachable"
    detail = redact_secrets(str(exc)).strip()
    label = f"{prefix} ({category})" if prefix else category
    return f"{label}: {detail}" if detail else label


class IntegrationError(RuntimeError):
    """An upstream service failed. Carries the service name so the agent can
    tell the user *which* part of the server is unreachable rather than
    emitting a generic apology."""

    def __init__(
        self,
        service: str,
        message: str,
        status_code: int | None = None,
        *,
        public_message: str | None = None,
    ):
        self.service = service
        self.status_code = status_code
        sanitized = _sanitize_text(message)
        self.public_message = (
            _sanitize_text(public_message)
            if public_message
            else _build_public_message(service, sanitized, status_code)
        )
        super().__init__(f"[{service}] {sanitized}" if sanitized else f"[{service}] request failed")


class NotConfigured(IntegrationError):
    """Credentials for this service are absent from the environment."""

    def __init__(self, service: str):
        super().__init__(service, "not configured")


class CircuitBreaker:
    """Three-state (closed / open / half-open) circuit breaker with single-probe gating.

    Prevents failing upstream services from repeatedly consuming retries and shared
    HTTP pool capacity. After ``threshold`` consecutive failures, the breaker opens
    for ``cooldown`` seconds and rejects callers immediately. Once ``cooldown``
    elapses, exactly one half-open probe is permitted while concurrent callers
    continue to fail fast; if the probe fails, the breaker immediately re-opens.
    """

    def __init__(self, threshold: int, cooldown: int, name: str = "service"):
        self.threshold = threshold
        self.cooldown = cooldown
        self.name = name
        self.failures = 0
        self.opened_at: float | None = None
        self._state: str = "closed"

    @property
    def state(self) -> str:
        if self._state == "open" and self.opened_at is None:
            return "closed"
        return self._state

    @property
    def is_open(self) -> bool:
        if self._state == "closed":
            return False
        if self._state == "half_open":
            return True
        if self.opened_at is None:
            return False
        if time.monotonic() - self.opened_at >= self.cooldown:
            return False
        return True

    def try_acquire(self) -> tuple[bool, bool]:
        """Attempt to start a call through the breaker.

        Returns ``(allowed, is_probe)``:
        - ``(True, False)`` when closed.
        - ``(True, True)`` when open and cooldown has elapsed (enters half-open,
          reserving the single in-flight probe slot).
        - ``(False, False)`` when open within cooldown or half-open with a probe
          already in flight.
        """
        if self._state == "closed":
            return True, False
        if self._state == "open":
            if self.opened_at is None:
                self._state = "closed"
                return True, False
            if time.monotonic() - self.opened_at >= self.cooldown:
                self._state = "half_open"
                return True, True
            return False, False
        return False, False

    def record_success(self) -> None:
        if self._state != "closed":
            log.info("[%s] circuit breaker closed after recovery", self.name)
        self.failures = 0
        self.opened_at = None
        self._state = "closed"

    def record_failure(self) -> None:
        self.failures += 1
        if self._state == "half_open":
            self._state = "open"
            self.opened_at = time.monotonic()
            log.warning(
                "[%s] circuit breaker re-opened after half-open probe failure",
                self.name,
            )
            return
        if self.failures >= self.threshold and self._state != "open":
            self._state = "open"
            self.opened_at = time.monotonic()
            log.error(
                "[%s] circuit breaker opened after %d failures",
                self.name,
                self.failures,
            )

    def cancel_probe(self) -> None:
        """Release an in-flight half-open probe that exited without recording an outcome."""
        if self._state == "half_open":
            self._state = "open"

    def reset(self) -> None:
        self.failures = 0
        self.opened_at = None
        self._state = "closed"

    def retry_after(self) -> int:
        if self.opened_at is None:
            return 0
        return max(0, int(self.cooldown - (time.monotonic() - self.opened_at)))

    def snapshot(self) -> dict[str, Any]:
        """Return structured telemetry for diagnostics endpoints."""
        return {
            "state": self.state,
            "failures": self.failures,
            "threshold": self.threshold,
            "retry_after_seconds": self.retry_after(),
        }


class CircuitBreakerOpenError(IntegrationError):
    """Raised when a service client's circuit breaker rejects a call during cooldown."""

    def __init__(self, service: str, retry_after: int = 0):
        self.retry_after = max(0, int(retry_after))
        super().__init__(
            service,
            f"circuit breaker open (retry in {self.retry_after}s)",
            public_message=_format_breaker_open_public_message(service, self.retry_after),
        )


class ServiceMaintenanceError(IntegrationError):
    """Raised when an integration is paused in maintenance mode by an admin."""

    def __init__(
        self,
        service: str,
        message: str = "service is in maintenance mode",
        status_code: int | None = 503,
        *,
        public_message: str | None = None,
    ):
        super().__init__(
            service,
            message,
            status_code=status_code,
            public_message=public_message or f"[{service}] in maintenance mode",
        )


TRANSIENT_SERVICE_ERRORS: tuple[type[IntegrationError], ...] = (
    ServiceMaintenanceError,
    CircuitBreakerOpenError,
)


def format_service_unavailable_reason(service_label: str, exc: IntegrationError) -> str:
    """Return a safe, user-facing unavailable reason classified by failure type."""
    if isinstance(exc, ServiceMaintenanceError):
        return f"{service_label} is in maintenance mode"
    if isinstance(exc, CircuitBreakerOpenError):
        retry_s = max(0, int(exc.retry_after))
        if retry_s > 0:
            return f"{service_label} is temporarily unavailable (retry in {retry_s}s)"
        return f"{service_label} is temporarily unavailable; please retry shortly"
    if exc.status_code in {401, 403}:
        return f"{service_label} authentication failed"
    return f"{service_label} is not responding"


def log_integration_failure(
    logger: logging.Logger,
    context: str,
    exc: BaseException,
    *,
    service: str | None = None,
    detail: str | None = None,
) -> str:
    """Log an integration failure at DEBUG for maintenance/open-breaker or WARNING otherwise.

    Returns the sanitized error message so callers can reuse it for ``degraded`` maps.
    """
    sanitized = detail if detail is not None else sanitize_error_message(exc)
    svc = (service or "").strip().lower()
    if isinstance(exc, ServiceMaintenanceError):
        if svc:
            logger.debug("%s skipped (%s in maintenance mode)", context, svc)
        else:
            logger.debug("%s (maintenance mode)", context)
    elif isinstance(exc, CircuitBreakerOpenError):
        if svc:
            logger.debug("%s skipped (%s circuit breaker open): %s", context, svc, sanitized)
        else:
            logger.debug("%s (circuit breaker open): %s", context, sanitized)
    else:
        if svc:
            logger.warning("%s (%s): %s", context, svc, sanitized)
        else:
            logger.warning("%s: %s", context, sanitized)
    return sanitized


T = TypeVar("T")


class _InflightEntry:
    __slots__ = ("task", "waiters")

    def __init__(self, task: asyncio.Task[Any]) -> None:
        self.task = task
        self.waiters = 0


def _consume_task_exception(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


@dataclass(slots=True)
class IntegrationCallResult(Generic[T]):
    """Structured outcome of a maintenance-aware integration call."""

    service: str
    value: T
    status: Literal["ok", "maintenance", "degraded"] = "ok"
    error: str | None = None
    exception: Exception | None = None


def record_maintenance(maintenance: list[str] | None, service: str) -> None:
    """Append a normalized service name to `maintenance` without duplicates."""
    if maintenance is None:
        return
    key = (service or "").strip().lower()
    if key and key not in maintenance:
        maintenance.append(key)


async def call_integration(
    service: str,
    fn: Callable[[], Awaitable[T]],
    *,
    default: T,
    degraded: dict[str, str] | None = None,
    maintenance: list[str] | None = None,
    logger: logging.Logger | None = None,
    context: str | None = None,
    outage_tracker: Any | None = None,
) -> IntegrationCallResult[T]:
    """Invoke an integration call with consistent maintenance gating and outcome classification.

    Checks ``is_service_in_maintenance`` before invoking ``fn`` so paused
    services are skipped cleanly without warning logs or degraded entries.
    In-flight ``ServiceMaintenanceError`` exceptions are likewise logged at
    ``DEBUG`` and recorded in ``maintenance``; ``CircuitBreakerOpenError``
    exceptions are always logged at ``DEBUG`` and recorded in ``degraded``;
    all other exceptions are sanitized with ``sanitize_error_message``,
    logged at ``WARNING`` (or deduplicated via ``outage_tracker`` when
    supplied), and recorded in ``degraded``.
    """
    key = (service or "").strip().lower()
    active_log = logger or log

    if is_service_in_maintenance(key):
        if outage_tracker is not None:
            outage_tracker.clear(key)
        if context:
            active_log.debug("%s skipped (%s in maintenance mode)", context, key)
        else:
            active_log.debug("Skipped %s call (maintenance mode)", key)
        record_maintenance(maintenance, key)
        return IntegrationCallResult(service=key, value=default, status="maintenance")

    try:
        value = await fn()
    except ServiceMaintenanceError as exc:
        svc = (exc.service or key).strip().lower()
        if outage_tracker is not None:
            outage_tracker.clear(svc)
        if context:
            active_log.debug("%s skipped (%s in maintenance mode)", context, svc)
        else:
            active_log.debug("Skipped %s call (maintenance mode)", svc)
        record_maintenance(maintenance, svc)
        return IntegrationCallResult(service=svc, value=default, status="maintenance")
    except Exception as exc:  # noqa: BLE001
        sanitized = sanitize_error_message(exc)
        svc = (
            exc.service.strip().lower()
            if isinstance(exc, IntegrationError) and exc.service
            else key
        )
        if isinstance(exc, CircuitBreakerOpenError):
            log_integration_failure(
                active_log,
                context or "Integration call",
                exc,
                service=svc,
                detail=sanitized,
            )
        elif outage_tracker is not None:
            outage_tracker.record_failure(
                svc,
                active_log,
                "%s unavailable (%s): %s",
                context or "Integration call",
                svc,
                sanitized,
                repeat_message="%s still unavailable (%s): %s",
            )
        else:
            log_integration_failure(
                active_log,
                f"{context} failed" if context else "Integration call failed",
                exc,
                service=svc,
                detail=sanitized,
            )
        if degraded is not None:
            degraded.setdefault(svc, sanitized)
        return IntegrationCallResult(
            service=svc,
            value=default,
            status="degraded",
            error=sanitized,
            exception=exc,
        )

    if outage_tracker is not None:
        outage_tracker.record_recovery(
            key,
            active_log,
            "%s recovered",
            context or key,
        )
    return IntegrationCallResult(service=key, value=value, status="ok")


_SERVICE_CACHE_REGISTRY: dict[str, list[Callable[[], None]]] = {}


def clear_service_caches(
    service: str,
    client: DiagnosticClient | None = None,
) -> None:
    """Clear all method caches on ``client`` and registered module-level caches for ``service``."""
    key = (service or "").strip().lower()
    if client is not None:
        for attr in dir(client):
            fn = getattr(client, attr, None)
            if callable(fn) and hasattr(fn, "cache_clear"):
                try:
                    fn.cache_clear()
                except Exception:  # noqa: BLE001
                    pass
    if key:
        for cache_clear in list(_SERVICE_CACHE_REGISTRY.get(key, ())):
            try:
                cache_clear()
            except Exception:  # noqa: BLE001
                pass


def async_ttl_cache(
    ttl: int,
    maxsize: int = 256,
    *,
    cache_none: bool = True,
    service: str | None = None,
) -> Callable[[Callable[..., Awaitable[T]]], Callable[..., Awaitable[T]]]:
    """TTL cache for async methods and module-level helpers.

    Concurrent callers with the same key share a single in-flight request, so a
    burst of identical questions produces one upstream call rather than N.
    Every caller is shielded from sibling cancellations; the shared upstream
    task is only cancelled once all active waiters disconnect.

    When ``service`` is provided, the decorated function registers its
    ``cache_clear`` callback under that normalized service name (so
    ``clear_service_caches`` invalidates it alongside client method caches) and
    respects maintenance checks for that service.
    """
    normalized_service = (service or "").strip().lower() or None

    def decorator(func: Callable[..., Awaitable[T]]) -> Callable[..., Awaitable[T]]:
        entries: OrderedDict[str, tuple[float, Any]] = OrderedDict()
        inflight: dict[str, _InflightEntry] = {}
        generation = 0

        def _put(key: str, value: Any) -> None:
            if maxsize <= 0:
                return
            entries[key] = (time.monotonic(), value)
            entries.move_to_end(key)
            while len(entries) > maxsize:
                entries.popitem(last=False)

        def _paused_service_name(args: tuple) -> str | None:
            if args and isinstance(args[0], ServiceClient):
                client = args[0]
                if client.base_url and is_service_in_maintenance(client.name):
                    return client.name
            if normalized_service is not None and is_service_in_maintenance(normalized_service):
                return normalized_service
            return None

        def make_key(args: tuple, kwargs: dict) -> str:
            # Include client name/type for bound ServiceClient methods (e.g. radarr vs sonarr)
            # without discarding args[0] on standalone cached functions.
            if args and isinstance(args[0], ServiceClient):
                client_id = getattr(args[0], "name", type(args[0]).__name__)
                key_args: Any = [client_id, args[1:]]
            else:
                key_args = args
            payload = json.dumps([key_args, sorted(kwargs.items())], default=str)
            return hashlib.sha256(payload.encode()).hexdigest()

        def _cache_service_name(args: tuple) -> str | None:
            if args and isinstance(args[0], ServiceClient):
                return args[0].name
            return normalized_service

        def _deadline_exceeded_error(args: tuple) -> Exception:
            service_name = _cache_service_name(args)
            if service_name is not None:
                return IntegrationError(
                    service_name,
                    format_transport_error(
                        httpx.TimeoutException("request deadline exceeded")
                    ),
                )
            return TimeoutError("request deadline exceeded")

        @functools.wraps(func)
        async def wrapper(*args, **kwargs) -> T:
            paused_service = _paused_service_name(args)
            if paused_service is not None:
                raise ServiceMaintenanceError(paused_service)

            key = make_key(args, kwargs)
            now = time.monotonic()

            hit = entries.get(key)
            if hit is not None and now - hit[0] < ttl:
                entries.move_to_end(key)
                return hit[1]

            deadline = _request_deadline_var.get()
            if deadline is not None and deadline - now <= 0:
                raise _deadline_exceeded_error(args)

            entry = inflight.get(key)
            if entry is None:
                new_entry: _InflightEntry | None = None
                fetch_generation = generation

                async def _fetch() -> T:
                    try:
                        result = await func(*args, **kwargs)
                        if (
                            (cache_none or result is not None)
                            and fetch_generation == generation
                            and _paused_service_name(args) is None
                        ):
                            _put(key, result)
                        return result
                    finally:
                        if new_entry is not None and inflight.get(key) is new_entry:
                            inflight.pop(key, None)

                task: asyncio.Task[T] = asyncio.create_task(_fetch())
                task.add_done_callback(_consume_task_exception)
                if task.done():
                    return task.result()
                new_entry = _InflightEntry(task)
                inflight[key] = new_entry
                entry = new_entry

            entry.waiters += 1
            try:
                if deadline is None:
                    return await asyncio.shield(entry.task)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise _deadline_exceeded_error(args)
                try:
                    return await asyncio.wait_for(
                        asyncio.shield(entry.task),
                        timeout=remaining,
                    )
                except TimeoutError as exc:
                    raise _deadline_exceeded_error(args) from exc
            finally:
                entry.waiters -= 1
                if entry.waiters == 0 and not entry.task.done():
                    if inflight.get(key) is entry:
                        inflight.pop(key, None)
                    entry.task.cancel()

        def cache_clear() -> None:
            nonlocal generation
            generation += 1
            entries.clear()
            inflight.clear()

        def cache_get(*args, **kwargs) -> Any:
            if _paused_service_name(args) is not None:
                return None
            key = make_key(args, kwargs)
            hit = entries.get(key)
            if hit is not None and time.monotonic() - hit[0] < ttl:
                entries.move_to_end(key)
                return hit[1]
            return None

        def cache_has(*args, **kwargs) -> bool:
            if _paused_service_name(args) is not None:
                return False
            key = make_key(args, kwargs)
            hit = entries.get(key)
            return hit is not None and time.monotonic() - hit[0] < ttl

        def cache_set(value: Any, *args, **kwargs) -> None:
            if _paused_service_name(args) is not None:
                return
            if not cache_none and value is None:
                return
            key = make_key(args, kwargs)
            _put(key, value)

        wrapper.cache_clear = cache_clear  # type: ignore[attr-defined]
        wrapper.cache_get = cache_get  # type: ignore[attr-defined]
        wrapper.cache_has = cache_has  # type: ignore[attr-defined]
        wrapper.cache_set = cache_set  # type: ignore[attr-defined]
        if normalized_service is not None:
            _SERVICE_CACHE_REGISTRY.setdefault(normalized_service, []).append(cache_clear)
        return wrapper

    return decorator


@runtime_checkable
class DiagnosticClient(Protocol):
    """Shared diagnostic contract for local and external integration clients."""

    name: str
    breaker: CircuitBreaker

    @property
    def configured(self) -> bool: ...

    async def probe(self) -> dict[str, Any]: ...

    def has_active_recovery_state(self) -> bool: ...

    def reset_recovery_state(self) -> None: ...


class ServiceClient:
    """Base class for a JSON HTTP upstream."""

    name: str = "service"

    def __init__(self, base_url: str | None, timeout: float = DEFAULT_TIMEOUT):
        self.base_url = base_url.rstrip("/") if base_url else None
        self.timeout = timeout
        self.breaker = CircuitBreaker(
            settings.lan_circuit_breaker_threshold,
            settings.lan_circuit_breaker_cooldown,
            name=self.name,
        )
        self._probe_outages = OutageTracker()

    @property
    def configured(self) -> bool:
        return bool(self.base_url)

    def unavailable_reason(self) -> str | None:
        """Return why this client cannot accept batch work, or None if available.

        Checks configuration first so unconfigured clients do not trigger a lazy
        maintenance-state DB lookup, then maintenance mode, then open breaker.
        """
        if not self.configured:
            return "not_configured"
        if is_service_in_maintenance(self.name):
            return "maintenance"
        if self.breaker.is_open:
            return "circuit_breaker_open"
        return None

    def is_available(self) -> bool:
        """Return True when configured, not in maintenance, and circuit breaker is not open."""
        return self.unavailable_reason() is None

    def has_active_recovery_state(self) -> bool:
        """Return True when transient circuit-breaker failure state is active."""
        return self.breaker.state != "closed" or self.breaker.failures > 0

    def reset_recovery_state(self) -> None:
        """Reset transient failure/backoff state before an operator-triggered recovery probe."""
        self.breaker.reset()

    def _headers(self) -> dict[str, str]:
        return {"Accept": "application/json"}

    def _require(self) -> str:
        if not self.base_url:
            raise NotConfigured(self.name)
        if is_service_in_maintenance(self.name):
            raise ServiceMaintenanceError(self.name)
        return self.base_url

    async def _get_http_client(self) -> httpx.AsyncClient:
        return await get_http_client()

    def _breaker_open_error(self, retry_after: int) -> IntegrationError:
        """The error raised when this client's circuit breaker rejects a call."""
        return CircuitBreakerOpenError(self.name, retry_after)

    async def _send(
        self,
        method: str,
        url: str,
        *,
        timeout: float | httpx.Timeout | None = None,
        connect_only_retries: bool = False,
        max_attempts: int | None = None,
        deadline: float | None = None,
        record_breaker_success: bool = True,
        record_read_timeout_failure: bool = True,
        **kwargs,
    ) -> httpx.Response:
        deadline = effective_request_deadline(deadline)
        if deadline is not None and deadline - time.monotonic() <= 0:
            raise httpx.TimeoutException("request deadline exceeded")

        allowed, is_probe = self.breaker.try_acquire()
        if not allowed:
            raise self._breaker_open_error(self.breaker.retry_after())

        is_safe = (not connect_only_retries) and method.upper() in SAFE_HTTP_METHODS
        retry_errors = TRANSPORT_RETRY_ERRORS if is_safe else CONNECT_RETRY_ERRORS
        default_max_attempts = (
            SAFE_RETRY_ATTEMPTS if is_safe else CONNECT_RETRY_ATTEMPTS
        )
        # A half-open probe gets exactly one attempt so a dead service is not
        # hammered while the breaker decides whether to close again.
        if is_probe:
            effective_max_attempts = 1
        elif max_attempts is not None:
            effective_max_attempts = max(1, min(int(max_attempts), default_max_attempts))
        else:
            effective_max_attempts = default_max_attempts
        structured_timeout = build_timeout(self.timeout if timeout is None else timeout)

        try:
            for attempt in range(effective_max_attempts):
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise httpx.TimeoutException("request deadline exceeded")
                    attempt_timeout = _cap_timeout_to_remaining(structured_timeout, remaining)
                else:
                    attempt_timeout = structured_timeout

                client = await self._get_http_client()
                try:
                    response = await client.request(
                        method,
                        url,
                        timeout=attempt_timeout,
                        **kwargs,
                    )
                except retry_errors:
                    if attempt + 1 >= effective_max_attempts:
                        raise
                    delay = RETRY_BACKOFF_BASE * (2**attempt)
                    if deadline is not None and deadline - time.monotonic() <= delay:
                        raise
                    await asyncio.sleep(delay)
                    continue

                if response.status_code >= 500:
                    self.breaker.record_failure()
                elif record_breaker_success:
                    self.breaker.record_success()
                return response
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            if record_read_timeout_failure or not isinstance(exc, httpx.ReadTimeout):
                self.breaker.record_failure()
            raise
        finally:
            if is_probe:
                self.breaker.cancel_probe()

        raise RuntimeError("unreachable")  # pragma: no cover

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json_body: Any = None,
        json: Any = None,
        headers: dict[str, str] | None = None,
        base_url: str | None = None,
        timeout: float | httpx.Timeout | None = None,
        deadline: float | None = None,
        max_attempts: int | None = None,
    ) -> Any:
        base = self._require()
        target_base = base_url.rstrip("/") if base_url is not None else base
        url = f"{target_base}{path}"
        merged = {**self._headers(), **(headers or {})}
        body = json if json is not None else json_body

        effective_deadline = effective_request_deadline(deadline)

        try:
            response = await self._send(
                method,
                url,
                params=params,
                json=body,
                headers=merged,
                timeout=timeout,
                deadline=effective_deadline,
                max_attempts=max_attempts,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code >= 400:
            detail = _sanitize_text(response.text[:4000])
            msg = f"HTTP {response.status_code}: {detail}" if detail else f"HTTP {response.status_code}"
            raise IntegrationError(
                self.name,
                msg,
                status_code=response.status_code,
            )

        if not response.content:
            return None
        try:
            return response.json()
        except ValueError as exc:
            raise IntegrationError(self.name, "response was not valid JSON") from exc

    async def get(self, path: str, **kwargs) -> Any:
        return await self.request("GET", path, **kwargs)

    async def post(self, path: str, **kwargs) -> Any:
        return await self.request("POST", path, **kwargs)

    async def put(self, path: str, **kwargs) -> Any:
        return await self.request("PUT", path, **kwargs)

    async def probe(self) -> dict[str, Any]:
        """Structured reachability probe for diagnostics. Never raises."""
        checked_at = datetime.now(UTC).isoformat()
        maintenance = is_service_in_maintenance(self.name)

        if not self.configured:
            return {
                "configured": False,
                "reachable": False,
                "maintenance": maintenance,
                "latency_ms": None,
                "status_code": None,
                "error": None,
                "error_code": None,
                "checked_at": None,
                "circuit_breaker": self.breaker.snapshot(),
            }

        if maintenance:
            self._probe_outages.clear(self.name)
            return {
                "configured": True,
                "reachable": False,
                "maintenance": True,
                "latency_ms": 0,
                "status_code": 503,
                "error": "Service is in maintenance mode",
                "error_code": "maintenance_mode",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }

        started = time.perf_counter()
        try:
            await self.healthcheck()
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            self._probe_outages.record_recovery(
                self.name,
                log,
                "%s health probe recovered (latency_ms=%s)",
                self.name,
                latency_ms,
            )
            return {
                "configured": True,
                "reachable": True,
                "maintenance": False,
                "latency_ms": latency_ms,
                "status_code": 200,
                "error": None,
                "error_code": None,
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }
        except Exception as exc:  # noqa: BLE001 - status reporting must not fail
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            status_code = exc.status_code if isinstance(exc, IntegrationError) else None
            sanitized = sanitize_error_message(exc)
            in_maintenance = is_service_in_maintenance(self.name) or isinstance(
                exc, ServiceMaintenanceError
            )
            if in_maintenance:
                error_code = "maintenance_mode"
                self._probe_outages.clear(self.name)
                log.debug("%s health probe skipped (maintenance mode)", self.name)
            elif isinstance(exc, CircuitBreakerOpenError):
                error_code = "circuit_breaker_open"
                status_code = None
                latency_ms = None
                log.debug(
                    "%s health probe skipped (circuit breaker open): %s",
                    self.name,
                    sanitized,
                )
            else:
                if status_code is not None:
                    error_code = "http_error"
                else:
                    error_code = "unreachable"
                self._probe_outages.record_failure(
                    self.name,
                    log,
                    "%s health probe failed (status=%s, error_code=%s, latency_ms=%s): %s",
                    self.name,
                    status_code,
                    error_code,
                    latency_ms,
                    sanitized,
                    repeat_message="%s health probe still failing (status=%s, error_code=%s, latency_ms=%s): %s",
                )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": in_maintenance,
                "latency_ms": latency_ms,
                "status_code": status_code,
                "error": sanitized,
                "error_code": error_code,
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }

    async def ping(self) -> bool:
        """Cheap reachability check for backward compatibility. Never raises."""
        result = await self.probe()
        return bool(result.get("reachable"))

    async def healthcheck(self) -> Any:
        raise NotImplementedError
