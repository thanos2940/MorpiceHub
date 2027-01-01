"""Plex OAuth PIN flow, plus the authorisation check that follows it.

Authentication proves someone owns a Plex account. That is not enough — it must
be an account with access to *this* server, or anyone on the internet with a
free Plex account could sign in and start talking to the agent. The two-step
check in `authorise` closes that gap.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any
from urllib.parse import urlencode

import httpx

from app.config import settings
from app.integrations.base import (
    EXTERNAL_PROBE_TIMEOUT,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    _request_deadline_var,
    format_transport_error,
)
from app.integrations.plex import PLEX_TV, client_identifier, plex_client_headers
from app.integrations.tautulli import tautulli
from app.redaction import sanitize_error_message

log = logging.getLogger(__name__)

# When plex.tv confirms server access first, wait briefly for Tautulli to
# return tautulli_user_id so healthy logins still populate it.
TAUTULLI_GRACE_WINDOW_SECONDS = 0.5


class PlexTvClient(ServiceClient):
    name = "plex.tv"

    def __init__(self) -> None:
        super().__init__(PLEX_TV)

    @property
    def configured(self) -> bool:
        return True

    async def healthcheck(self) -> Any:
        base = self._require()
        try:
            response = await self._send(
                "GET",
                f"{base}/api/v2/ping",
                headers=plex_client_headers(),
                timeout=EXTERNAL_PROBE_TIMEOUT,
                max_attempts=1,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        # /api/v2/ping returns 401 without a user token, which still confirms plex.tv is reachable.
        if response.status_code in {200, 204, 401}:
            return True

        detail = sanitize_error_message(response.text[:4000])
        msg = (
            f"HTTP {response.status_code}: {detail}"
            if detail
            else f"HTTP {response.status_code}"
        )
        raise IntegrationError(
            self.name,
            msg,
            status_code=response.status_code,
        )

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


def _log_authorisation_error(backend: str, exc: Exception) -> None:
    """Log expected maintenance/breaker cooldowns at INFO and unexpected errors at WARNING."""
    if isinstance(exc, ServiceMaintenanceError):
        log.info("%s authorisation check skipped (maintenance mode): %s", backend, exc)
    elif isinstance(exc, CircuitBreakerOpenError):
        log.info("%s authorisation check skipped (circuit breaker open): %s", backend, exc)
    else:
        log.warning("%s authorisation check failed: %s", backend, exc)


def _select_primary_integration_error(
    errors: list[IntegrationError],
) -> IntegrationError | None:
    """Pick the most actionable IntegrationError across failed auth backends.

    Precedence:
    1. ServiceMaintenanceError
    2. CircuitBreakerOpenError (shortest positive retry_after when multiple are open)
    3. First generic IntegrationError
    """
    if not errors:
        return None
    for err in errors:
        if isinstance(err, ServiceMaintenanceError):
            return err
    breaker_errors = [err for err in errors if isinstance(err, CircuitBreakerOpenError)]
    if breaker_errors:
        positive_breakers = [err for err in breaker_errors if err.retry_after > 0]
        if positive_breakers:
            return min(positive_breakers, key=lambda err: err.retry_after)
        return breaker_errors[0]
    return errors[0]


def _remaining_deadline() -> float | None:
    deadline = _request_deadline_var.get()
    if deadline is None:
        return None
    return max(0.0, deadline - time.monotonic())


async def _cancel_task(task: asyncio.Task[Any] | None) -> None:
    if task is None:
        return
    if not task.done():
        task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        if not task.cancelled():
            raise
    except Exception:  # noqa: BLE001 - losing task's error is irrelevant once access is decided
        pass


def _allowed_decision(*, tautulli_user_id: str | None, reason: str) -> dict:
    return {
        "allowed": True,
        "is_admin": False,
        "tautulli_user_id": tautulli_user_id,
        "reason": reason,
        "upstream_error": None,
        "upstream_exception": None,
        "upstream_errors": [],
    }


async def authorise(account: dict, token: str) -> dict:
    """Decide whether this Plex account may use the hub, and with what role.

    Returns {"allowed": bool, "is_admin": bool, "tautulli_user_id": str | None,
             "reason": str, "upstream_error": str | None,
             "upstream_exception": IntegrationError | None,
             "upstream_errors": list[IntegrationError]}.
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

    async def _check_tautulli() -> str | None:
        user = await tautulli.find_user(plex_user_id)
        if user:
            return str(user.get("user_id"))
        return None

    async def _check_plex() -> bool:
        for resource in await plex_tv.get_resources(token):
            if resource.get("clientIdentifier") == settings.plex_machine_id:
                return True
        return False

    tautulli_task: asyncio.Task[str | None] | None = (
        asyncio.create_task(_check_tautulli()) if tautulli.configured else None
    )
    plex_task: asyncio.Task[bool] | None = (
        asyncio.create_task(_check_plex()) if settings.plex_machine_id else None
    )
    checks_attempted = int(tautulli_task is not None) + int(plex_task is not None)
    errors_by_backend: dict[str, tuple[str, IntegrationError | None]] = {}

    pending: set[asyncio.Task[Any]] = {
        task for task in (tautulli_task, plex_task) if task is not None
    }

    try:
        while pending:
            timeout = _remaining_deadline()
            if timeout is not None and timeout <= 0:
                break
            done, pending = await asyncio.wait(
                pending,
                timeout=timeout,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                break

            # Prefer Tautulli first when both finish in the same tick so we keep
            # tautulli_user_id immediately.
            if tautulli_task is not None and tautulli_task in done:
                exc = tautulli_task.exception()
                if exc is None:
                    tautulli_user_id = tautulli_task.result()
                    if tautulli_user_id:
                        await _cancel_task(plex_task)
                        return _allowed_decision(
                            tautulli_user_id=tautulli_user_id,
                            reason="known to Tautulli",
                        )
                else:
                    _log_authorisation_error("Tautulli", exc)
                    errors_by_backend["tautulli"] = (
                        _public_error(exc),
                        exc if isinstance(exc, IntegrationError) else None,
                    )

            if plex_task is not None and plex_task in done:
                exc = plex_task.exception()
                if exc is None:
                    if plex_task.result():
                        if tautulli_task is not None and tautulli_task in pending:
                            grace = TAUTULLI_GRACE_WINDOW_SECONDS
                            rem = _remaining_deadline()
                            if rem is not None:
                                grace = min(grace, rem)
                            if grace > 0:
                                grace_done, _ = await asyncio.wait(
                                    {tautulli_task}, timeout=grace
                                )
                                if tautulli_task in grace_done:
                                    t_exc = tautulli_task.exception()
                                    if t_exc is None:
                                        tautulli_user_id = tautulli_task.result()
                                        if tautulli_user_id:
                                            return _allowed_decision(
                                                tautulli_user_id=tautulli_user_id,
                                                reason="known to Tautulli",
                                            )
                                    else:
                                        _log_authorisation_error("Tautulli", t_exc)
                            await _cancel_task(tautulli_task)
                        return _allowed_decision(
                            tautulli_user_id=None,
                            reason="shared server access",
                        )
                else:
                    _log_authorisation_error("Plex resources", exc)
                    errors_by_backend["plex.tv"] = (
                        _public_error(exc),
                        exc if isinstance(exc, IntegrationError) else None,
                    )

        # Any task still pending here hit the shared request deadline.
        for task in list(pending):
            await _cancel_task(task)
            if task is tautulli_task:
                timeout_exc = IntegrationError(
                    "tautulli", "timed out: request deadline exceeded"
                )
                _log_authorisation_error("Tautulli", timeout_exc)
                errors_by_backend["tautulli"] = (_public_error(timeout_exc), timeout_exc)
            elif task is plex_task:
                timeout_exc = IntegrationError(
                    "plex.tv", "timed out: request deadline exceeded"
                )
                _log_authorisation_error("Plex resources", timeout_exc)
                errors_by_backend["plex.tv"] = (_public_error(timeout_exc), timeout_exc)
    finally:
        for task in (tautulli_task, plex_task):
            if task is not None and not task.done():
                await _cancel_task(task)

    errors: list[str] = []
    integration_errors: list[IntegrationError] = []
    for backend_key in ("tautulli", "plex.tv"):
        if backend_key in errors_by_backend:
            msg, int_exc = errors_by_backend[backend_key]
            errors.append(msg)
            if int_exc is not None:
                integration_errors.append(int_exc)

    if checks_attempted > 0 and len(errors) == checks_attempted:
        return {
            "allowed": False,
            "is_admin": False,
            "tautulli_user_id": None,
            "reason": "authorisation backends unavailable",
            "upstream_error": "; ".join(errors),
            "upstream_exception": _select_primary_integration_error(integration_errors),
            "upstream_errors": integration_errors,
        }

    return {
        "allowed": False,
        "is_admin": False,
        "tautulli_user_id": None,
        "reason": "no access to this server",
        "upstream_error": None,
        "upstream_exception": None,
        "upstream_errors": [],
    }
