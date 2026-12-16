"""Plex OAuth PIN flow, plus the authorisation check that follows it.

Authentication proves someone owns a Plex account. That is not enough — it must
be an account with access to *this* server, or anyone on the internet with a
free Plex account could sign in and start talking to the agent. The two-step
check in `authorise` closes that gap.
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import urlencode

from app.config import settings
from app.integrations.base import IntegrationError, ServiceClient
from app.integrations.plex import PLEX_TV, client_identifier, plex_client_headers
from app.integrations.tautulli import tautulli

log = logging.getLogger(__name__)


class PlexTvClient(ServiceClient):
    name = "plex.tv"

    def __init__(self) -> None:
        super().__init__(PLEX_TV)

    @property
    def configured(self) -> bool:
        return True

    async def healthcheck(self) -> Any:
        return await self.get("/api/v2/ping", headers=plex_client_headers())

    async def create_pin(self) -> dict:
        """Ask Plex for a login PIN. `strong=true` yields a longer, safer code."""
        payload = await self.post(
            "/api/v2/pins",
            params={"strong": "true"},
            headers=plex_client_headers(),
        )
        return {"id": payload.get("id"), "code": payload.get("code")}

    async def check_pin(self, pin_id: int, code: str) -> str | None:
        """Poll a PIN. Returns the auth token once the user has approved it."""
        payload = await self.get(
            f"/api/v2/pins/{pin_id}",
            params={"code": code},
            headers=plex_client_headers(),
        )
        return (payload or {}).get("authToken") or None

    async def get_account(self, token: str) -> dict:
        payload = await self.get("/api/v2/user", headers=plex_client_headers(token))
        return {
            "plex_user_id": str(payload.get("id")),
            "plex_uuid": payload.get("uuid"),
            "username": payload.get("username") or payload.get("title"),
            "email": payload.get("email"),
            "avatar_url": payload.get("thumb"),
        }

    async def get_resources(self, token: str) -> list[dict]:
        payload = await self.get(
            "/api/v2/resources",
            params={"includeHttps": 1, "includeRelay": 1},
            headers=plex_client_headers(token),
        )
        return payload if isinstance(payload, list) else []


plex_tv = PlexTvClient()


def build_auth_url(code: str, forward_url: str) -> str:
    query = urlencode(
        {
            "clientID": client_identifier(),
            "code": code,
            "forwardUrl": forward_url,
            "context[device][product]": settings.app_name,
        }
    )
    return f"https://app.plex.tv/auth#?{query}"


def _public_error(exc: Exception) -> str:
    """A client-safe summary of an upstream failure (no bodies, URLs or secrets)."""
    if isinstance(exc, IntegrationError):
        return exc.public_message
    return "upstream check failed"


async def authorise(account: dict, token: str) -> dict:
    """Decide whether this Plex account may use the hub, and with what role.

    Returns {"allowed": bool, "is_admin": bool, "tautulli_user_id": str | None,
             "reason": str}.
    """
    plex_user_id = account["plex_user_id"]

    is_admin = bool(
        settings.admin_plex_user_id
        and str(settings.admin_plex_user_id) == str(plex_user_id)
    )
    if is_admin:
        return {
            "allowed": True,
            "is_admin": True,
            "tautulli_user_id": plex_user_id,
            "reason": "server owner",
        }

    checks_attempted = 0
    errors: list[str] = []

    # Primary check: Tautulli knows every account that has streamed here, and
    # gives us the id needed for per-user session lookups in one step.
    if tautulli.configured:
        checks_attempted += 1
        try:
            if user := await tautulli.find_user(plex_user_id):
                return {
                    "allowed": True,
                    "is_admin": False,
                    "tautulli_user_id": str(user.get("user_id")),
                    "reason": "known to Tautulli",
                    "upstream_error": None,
                }
        except Exception as exc:  # noqa: BLE001 - fall through to the backup check
            log.warning("Tautulli authorisation check failed: %s", exc)
            errors.append(_public_error(exc))

    # Fallback: a user with access who has never streamed won't be in Tautulli
    # yet, but the server will appear among their Plex resources.
    if settings.plex_machine_id:
        checks_attempted += 1
        try:
            for resource in await plex_tv.get_resources(token):
                if resource.get("clientIdentifier") == settings.plex_machine_id:
                    return {
                        "allowed": True,
                        "is_admin": False,
                        "tautulli_user_id": None,
                        "reason": "shared server access",
                        "upstream_error": None,
                    }
        except Exception as exc:  # noqa: BLE001
            log.warning("Plex resources authorisation check failed: %s", exc)
            errors.append(_public_error(exc))

    if checks_attempted > 0 and len(errors) == checks_attempted:
        return {
            "allowed": False,
            "is_admin": False,
            "tautulli_user_id": None,
            "reason": "authorisation backends unavailable",
            "upstream_error": "; ".join(errors),
        }

    return {
        "allowed": False,
        "is_admin": False,
        "tautulli_user_id": None,
        "reason": "no access to this server",
        "upstream_error": None,
    }
