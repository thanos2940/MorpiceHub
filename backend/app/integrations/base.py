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
import time
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

import httpx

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


_client: httpx.AsyncClient | None = None
_client_lock = asyncio.Lock()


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

        wrapper.cache_clear = entries.clear  # type: ignore[attr-defined]
        return wrapper

    return decorator


class ServiceClient:
    """Base class for a JSON HTTP upstream."""

    name: str = "service"

    def __init__(self, base_url: str | None, timeout: float = DEFAULT_TIMEOUT):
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
        return self.base_url

    async def _get_http_client(self) -> httpx.AsyncClient:
        return await get_http_client()

    async def _send(
        self,
        method: str,
        url: str,
        *,
        timeout: float | httpx.Timeout | None = None,
        connect_only_retries: bool = False,
        **kwargs,
    ) -> httpx.Response:
        is_safe = (not connect_only_retries) and method.upper() in SAFE_HTTP_METHODS
        retry_errors = TRANSPORT_RETRY_ERRORS if is_safe else CONNECT_RETRY_ERRORS
        max_attempts = SAFE_RETRY_ATTEMPTS if is_safe else CONNECT_RETRY_ATTEMPTS
        structured_timeout = build_timeout(self.timeout if timeout is None else timeout)

        for attempt in range(max_attempts):
            client = await self._get_http_client()
            try:
                return await client.request(
                    method,
                    url,
                    timeout=structured_timeout,
                    **kwargs,
                )
            except retry_errors:
                if attempt + 1 >= max_attempts:
                    raise
                await asyncio.sleep(RETRY_BACKOFF_BASE * (2**attempt))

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

    async def ping(self) -> bool:
        """Cheap reachability check for the admin panel. Never raises."""
        try:
            await self.healthcheck()
            return True
        except Exception as exc:  # noqa: BLE001 - status reporting must not fail
            log.debug("%s ping failed: %s", self.name, exc)
            return False

    async def healthcheck(self) -> Any:
        raise NotImplementedError
