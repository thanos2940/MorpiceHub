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
import functools
import hashlib
import json
import logging
import re
import threading
import time
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any, TypeVar

import httpx
from sqlmodel import Session, select
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential,
)

log = logging.getLogger(__name__)

# Cache TTLs in seconds, by data volatility.
TTL_LIVE = 10       # active sessions — must feel current
TTL_QUERY = 30      # library/queue lookups
TTL_METADATA = 300  # TMDB/TVDB metadata, user lists

_client: httpx.AsyncClient | None = None
_client_lock = asyncio.Lock()

# In-memory cache of persisted per-integration maintenance flags.
_maintenance_flags: dict[str, bool] = {}
_maintenance_loaded: bool = False
_maintenance_lock = threading.Lock()

_SECRET_PARAM_RE = re.compile(
    r"(?i)((?:api[_-]?key|apikey|token|x-plex-token|x-api-key|secret|password|passwd|pass|auth|sid)\s*[=:]\s*)([^\s&;,'\"\)\]]+)"
)
_AUTH_SCHEME_RE = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+")
_SERVICE_PREFIX_RE = re.compile(r"^\[[a-z0-9_-]+\]\s*", re.IGNORECASE)


def sanitize_error_message(message: Any, *, max_length: int = 240) -> str:
    """Strip secrets, API keys, tokens, and excess noise from diagnostic errors."""
    text = str(message or "").strip()
    if not text:
        return "Unknown error"

    text = _SERVICE_PREFIX_RE.sub("", text)

    # Redact any configured secrets from settings before returning to clients/logs.
    try:
        from app.config import settings

        secret_attrs = (
            "plex_token",
            "tautulli_api_key",
            "radarr_api_key",
            "sonarr_api_key",
            "pulsarr_api_key",
            "omnisub_api_key",
            "qbittorrent_password",
            "gemini_api_key",
            "discord_webhook_url",
            "session_secret",
            "smtp_password",
        )
        for attr in secret_attrs:
            val = getattr(settings, attr, None)
            if isinstance(val, str) and len(val.strip()) >= 4:
                text = text.replace(val.strip(), "[redacted]")
    except Exception:  # noqa: BLE001
        pass

    text = _SECRET_PARAM_RE.sub(r"\1[redacted]", text)
    text = _AUTH_SCHEME_RE.sub(r"\1 [redacted]", text)
    text = re.sub(r"\s+", " ", text).strip()

    if len(text) > max_length:
        text = text[: max_length - 1].rstrip() + "…"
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


def is_service_in_maintenance(service: str) -> bool:
    """Return True if the named integration is currently paused in maintenance mode."""
    global _maintenance_loaded
    if not _maintenance_loaded:
        with _maintenance_lock:
            if not _maintenance_loaded:
                from app.db import engine
                from app.models import IntegrationStateEntry

                try:
                    with Session(engine) as db_session:
                        rows = db_session.exec(select(IntegrationStateEntry)).all()
                    _maintenance_flags.clear()
                    for row in rows:
                        _maintenance_flags[row.service.strip().lower()] = bool(row.maintenance)
                    _maintenance_loaded = True
                except Exception as exc:  # noqa: BLE001
                    log.debug("Could not load integration maintenance state: %s", exc)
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
                    timeout=httpx.Timeout(10.0, connect=5.0),
                    limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
                    follow_redirects=True,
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


class IntegrationError(RuntimeError):
    """An upstream service failed. Carries the service name so the agent can
    tell the user *which* part of the server is unreachable rather than
    emitting a generic apology."""

    def __init__(self, service: str, message: str, status_code: int | None = None):
        self.service = service
        self.status_code = status_code
        super().__init__(f"[{service}] {message}")


class NotConfigured(IntegrationError):
    """Credentials for this service are absent from the environment."""

    def __init__(self, service: str):
        super().__init__(service, "not configured")


class ServiceMaintenanceError(IntegrationError):
    """Raised when an integration is paused in maintenance mode by an admin."""

    def __init__(
        self,
        service: str,
        message: str = "service is in maintenance mode",
        status_code: int | None = 503,
    ):
        super().__init__(service, message, status_code=status_code)


T = TypeVar("T")


def async_ttl_cache(
    ttl: int,
    maxsize: int = 256,
) -> Callable[[Callable[..., Awaitable[T]]], Callable[..., Awaitable[T]]]:
    """TTL cache for async methods.

    Concurrent callers with the same key share a single in-flight request, so a
    burst of identical questions produces one upstream call rather than N.
    """

    def decorator(func: Callable[..., Awaitable[T]]) -> Callable[..., Awaitable[T]]:
        entries: dict[str, tuple[float, Any]] = {}
        inflight: dict[str, asyncio.Task] = {}

        def make_key(args: tuple, kwargs: dict) -> str:
            # Include client name/type so distinct clients (e.g. radarr vs sonarr) don't collide.
            client_id = getattr(args[0], "name", type(args[0]).__name__) if args else ""
            payload = json.dumps([client_id, args[1:], sorted(kwargs.items())], default=str)
            return hashlib.sha256(payload.encode()).hexdigest()

        @functools.wraps(func)
        async def wrapper(*args, **kwargs) -> T:
            key = make_key(args, kwargs)
            now = time.monotonic()

            hit = entries.get(key)
            if hit is not None and now - hit[0] < ttl:
                return hit[1]

            existing = inflight.get(key)
            if existing is not None:
                return await asyncio.shield(existing)

            task = asyncio.create_task(func(*args, **kwargs))
            inflight[key] = task
            try:
                result = await task
            finally:
                inflight.pop(key, None)

            entries[key] = (time.monotonic(), result)
            if len(entries) > maxsize:
                oldest = min(entries, key=lambda k: entries[k][0])
                entries.pop(oldest, None)
            return result

        def cache_get(*args, **kwargs) -> Any:
            key = make_key(args, kwargs)
            hit = entries.get(key)
            if hit is not None and time.monotonic() - hit[0] < ttl:
                return hit[1]
            return None

        def cache_set(value: Any, *args, **kwargs) -> None:
            key = make_key(args, kwargs)
            entries[key] = (time.monotonic(), value)

        wrapper.cache_clear = entries.clear  # type: ignore[attr-defined]
        wrapper.cache_get = cache_get  # type: ignore[attr-defined]
        wrapper.cache_set = cache_set  # type: ignore[attr-defined]
        return wrapper

    return decorator


class ServiceClient:
    """Base class for a JSON HTTP upstream."""

    name: str = "service"

    def __init__(self, base_url: str | None, timeout: float = 10.0):
        self.base_url = base_url.rstrip("/") if base_url else None
        self.timeout = timeout

    @property
    def configured(self) -> bool:
        return bool(self.base_url)

    def _headers(self) -> dict[str, str]:
        return {"Accept": "application/json"}

    def _require(self) -> str:
        if not self.base_url:
            raise NotConfigured(self.name)
        if is_service_in_maintenance(self.name):
            raise ServiceMaintenanceError(self.name)
        return self.base_url

    @retry(
        retry=retry_if_exception_type((httpx.TransportError, httpx.TimeoutException)),
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=0.3, max=2),
        reraise=True,
    )
    async def _send(self, method: str, url: str, **kwargs) -> httpx.Response:
        client = await get_http_client()
        return await client.request(method, url, timeout=self.timeout, **kwargs)

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json_body: Any = None,
        json: Any = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        base = self._require()
        url = f"{base}{path}"
        merged = {**self._headers(), **(headers or {})}
        body = json if json is not None else json_body

        try:
            response = await self._send(
                method, url, params=params, json=body, headers=merged
            )
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise IntegrationError(self.name, f"unreachable: {exc}") from exc

        if response.status_code >= 400:
            detail = response.text[:300]
            raise IntegrationError(
                self.name,
                f"HTTP {response.status_code}: {detail}",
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
        checked_at = datetime.now(timezone.utc).isoformat()
        maintenance = is_service_in_maintenance(self.name)

        if not self.configured:
            return {
                "configured": False,
                "reachable": False,
                "maintenance": maintenance,
                "latency_ms": None,
                "status_code": None,
                "error": None,
                "checked_at": checked_at,
            }

        if maintenance:
            return {
                "configured": True,
                "reachable": False,
                "maintenance": True,
                "latency_ms": 0,
                "status_code": 503,
                "error": "Service is in maintenance mode",
                "checked_at": checked_at,
            }

        started = time.perf_counter()
        try:
            await self.healthcheck()
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            return {
                "configured": True,
                "reachable": True,
                "maintenance": False,
                "latency_ms": latency_ms,
                "status_code": 200,
                "error": None,
                "checked_at": checked_at,
            }
        except Exception as exc:  # noqa: BLE001 - status reporting must not fail
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            status_code = exc.status_code if isinstance(exc, IntegrationError) else None
            sanitized = sanitize_error_message(exc)
            log.warning(
                "%s health probe failed (status=%s, latency_ms=%s): %s",
                self.name,
                status_code,
                latency_ms,
                sanitized,
            )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": is_service_in_maintenance(self.name),
                "latency_ms": latency_ms,
                "status_code": status_code,
                "error": sanitized,
                "checked_at": checked_at,
            }

    async def ping(self) -> bool:
        """Cheap reachability check for backward compatibility. Never raises."""
        result = await self.probe()
        return bool(result.get("reachable"))

    async def healthcheck(self) -> Any:
        raise NotImplementedError
