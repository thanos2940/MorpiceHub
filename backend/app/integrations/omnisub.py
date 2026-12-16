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

import asyncio
import logging
from typing import Any

import httpx

from app.config import settings
from app.integrations.base import (
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    get_http_client,
)

log = logging.getLogger(__name__)

# Creating a request syncs the requested episodes and probes their containers
# over the owner's network shares before answering; a whole season can take a
# while. Lookups probe too. Status reads are cheap.
CREATE_TIMEOUT = 120.0
LOOKUP_TIMEOUT = 60.0

# Only failures where the request provably never left are retried.
_NEVER_SENT = (httpx.ConnectError, httpx.ConnectTimeout)
_ATTEMPTS = 3


class OmnisubError(IntegrationError):
    """An Omnisub failure, carrying its machine-readable code."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int | None = None,
        extra: dict | None = None,
    ):
        super().__init__("omnisub", message, status_code=status_code)
        self.code = code
        self.detail = message
        self.extra = extra or {}


class OmnisubMaintenanceError(OmnisubError, ServiceMaintenanceError):
    """Raised when Omnisub is paused in maintenance mode."""

    def __init__(self, message: str = "service is in maintenance mode"):
        OmnisubError.__init__(self, "maintenance", message, status_code=503)


class OmnisubClient(ServiceClient):
    name = "omnisub"

    def __init__(self) -> None:
        super().__init__((settings.omnisub_url or "").strip() or None, timeout=15.0)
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

    async def _call(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        timeout: float | None = None,
    ) -> Any:
        try:
            base = self._require().strip().rstrip("/")
        except ServiceMaintenanceError as exc:
            raise OmnisubMaintenanceError("service is in maintenance mode") from exc
        url = f"{base}{path}"
        response: httpx.Response | None = None
        for attempt in range(_ATTEMPTS):
            try:
                client = await get_http_client()
                response = await client.request(
                    method, url, json=json, headers=self._headers(),
                    timeout=timeout or self.timeout,
                )
                break
            except _NEVER_SENT as exc:
                if attempt + 1 == _ATTEMPTS:
                    raise OmnisubError("unreachable", f"unreachable: {exc}") from exc
                await asyncio.sleep(0.3 * 2**attempt)
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                # Past the connect, the server may have acted on it. Creating a
                # request is not idempotent, so this is reported, never retried.
                raise OmnisubError("unreachable", f"unreachable: {exc}") from exc
        assert response is not None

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
