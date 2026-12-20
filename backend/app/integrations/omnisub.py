"""Omnisub — the owner's context-aware subtitle translator.

The hub never extracts or translates anything itself. It resolves a title to
library ids, then hands Omnisub one request: "Greek subtitles for these
episodes". Omnisub syncs just those episodes from Sonarr/Radarr, pulls the
English subtitle out of the file if there is no sidecar, builds the show's
context guide and glossary on first use, and runs its normal translation queue.
The hub then polls the request and refreshes the Plex item once a subtitle
lands (see app/subtitles.py).

Errors come back with Omnisub's stable `code` ("not_in_library",
"too_many_episodes", ...) so callers branch on meaning rather than on message
text, which Omnisub is free to reword.
"""

from __future__ import annotations

import asyncio  # noqa: F401 - kept for test monkeypatching of omnisub.asyncio.sleep
import logging
from typing import Any

import httpx

from app.config import settings
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    build_timeout,
    format_transport_error,
    get_http_client,
)

log = logging.getLogger(__name__)

# Creating a request syncs the requested episodes and probes their containers
# over the owner's network shares before answering; a whole season can take a
# while. Lookups probe too. Status reads are cheap.
CREATE_TIMEOUT = 120.0
LOOKUP_TIMEOUT = 60.0


class OmnisubError(IntegrationError):
    """An Omnisub failure, carrying its machine-readable code."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int | None = None,
        extra: dict | None = None,
        *,
        public_message: str | None = None,
    ):
        super().__init__(
            "omnisub",
            message,
            status_code=status_code,
            public_message=public_message,
        )
        self.code = code
        self.detail = message
        self.extra = extra or {}


class OmnisubMaintenanceError(OmnisubError, ServiceMaintenanceError):
    """Raised when Omnisub is paused in maintenance mode."""

    def __init__(self, message: str = "service is in maintenance mode"):
        OmnisubError.__init__(self, "maintenance", message, status_code=503)


class OmnisubCircuitBreakerOpenError(OmnisubError, CircuitBreakerOpenError):
    """Raised when Omnisub's circuit breaker rejects a call during cooldown."""

    def __init__(self, retry_after: int = 0):
        retry_s = max(0, int(retry_after))
        CircuitBreakerOpenError.__init__(self, "omnisub", retry_s)
        self.status_code = 503
        self.code = "unreachable"
        self.detail = f"circuit breaker open (retry in {retry_s}s)"
        self.extra = {}


class OmnisubClient(ServiceClient):
    name = "omnisub"

    def __init__(self) -> None:
        super().__init__((settings.omnisub_url or "").strip() or None)
        self.api_key = (settings.omnisub_api_key or "").strip() or None

    @property
    def configured(self) -> bool:
        return bool(self.base_url)

    @property
    def language(self) -> str:
        return (settings.omnisub_language or "el").strip().lower()

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        key = (self.api_key or "").strip()
        if key:
            headers["X-Api-Key"] = key
        return headers

    async def _get_http_client(self) -> httpx.AsyncClient:
        return await get_http_client()

    def _breaker_open_error(self, retry_after: int) -> IntegrationError:
        return OmnisubCircuitBreakerOpenError(retry_after)

    async def _call(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        timeout: float | httpx.Timeout | None = None,
    ) -> Any:
        try:
            base = self._require().strip().rstrip("/")
        except ServiceMaintenanceError as exc:
            raise OmnisubMaintenanceError("service is in maintenance mode") from exc
        url = f"{base}{path}"
        effective_timeout = build_timeout(self.timeout if timeout is None else timeout)
        try:
            response = await self._send(
                method,
                url,
                json=json,
                headers=self._headers(),
                timeout=effective_timeout,
                connect_only_retries=True,
            )
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            # Past the connect, the server may have acted on it. Creating a
            # request is not idempotent, so this is reported, never retried.
            raise OmnisubError("unreachable", format_transport_error(exc)) from exc

        if response.status_code >= 400:
            body: Any = None
            try:
                body = response.json()
            except ValueError:
                pass
            body = body if isinstance(body, dict) else {}
            detail = body.get("detail")
            code = body.get("code")
            if not isinstance(detail, str):
                # FastAPI validation errors arrive as a list.
                detail = response.text[:300]
            if response.status_code in (401, 403):
                code = code or "unauthorized"
            raise OmnisubError(
                code or f"http_{response.status_code}",
                detail,
                status_code=response.status_code,
                extra={k: v for k, v in body.items() if k not in ("detail", "code")},
            )

        if not response.content:
            return None
        try:
            return response.json()
        except ValueError as exc:
            raise OmnisubError("bad_response", "response was not valid JSON") from exc

    async def healthcheck(self) -> Any:
        # Unlike /api/health this route is behind Omnisub's API key, so a pass
        # also proves the key is right.
        return await self._call("GET", "/api/on-demand/status")

    async def capabilities(self) -> dict:
        return await self._call("GET", "/api/on-demand/status") or {}

    async def lookup(self, query: dict) -> dict:
        """What Greek subtitles exist for a title. No side effects in Omnisub."""
        body = {"language": self.language, **query}
        return await self._call(
            "POST", "/api/on-demand/subtitles/lookup", json=body, timeout=LOOKUP_TIMEOUT
        ) or {}

    async def request_subtitles(self, query: dict) -> dict:
        """File a request. Omnisub routes each episode into extraction/translation."""
        body = {"language": self.language, "client": "morpicehub", **query}
        return await self._call(
            "POST", "/api/on-demand/subtitles", json=body, timeout=CREATE_TIMEOUT
        ) or {}

    async def get_request(self, request_id: str) -> dict:
        return await self._call("GET", f"/api/on-demand/subtitles/{request_id}") or {}

    async def cancel_request(self, request_id: str) -> dict:
        return await self._call("POST", f"/api/on-demand/subtitles/{request_id}/cancel") or {}

    async def shift(self, query: dict) -> dict:
        """Permanently move one episode's subtitles by `offset_ms` (positive = later).

        Not idempotent (each call moves them again), so like a create it is
        never retried once the request may have left.
        """
        body = {"language": self.language, "client": "morpicehub", **query}
        return await self._call(
            "POST", "/api/on-demand/subtitles/shift", json=body, timeout=LOOKUP_TIMEOUT
        ) or {}


omnisub = OmnisubClient()
