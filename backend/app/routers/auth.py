"""Sign-in, sign-out, and the current-user endpoint."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel
from sqlmodel import Session, select

from app.auth.deps import get_current_user
from app.auth.plex_oauth import authorise, build_auth_url, plex_tv
from app.config import settings
from app.db import get_session, run_db
from app.errors import StructuredHTTPException, map_integration_error
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    remaining_deadline,
    scoped_deadline,
)
from app.integrations.pulsarr import pulsarr
from app.models import Role, User, utcnow
from app.security import (
    COOKIE_NAME,
    PIN_COOKIE_NAME,
    SESSION_MAX_AGE,
    encrypt_token,
    issue_pin_cookie,
    issue_session,
    read_pin_cookie,
)

log = logging.getLogger(__name__)
router = APIRouter(tags=["auth"])


class PublicUser(BaseModel):
    """What the browser is allowed to know about the signed-in user.

    Deliberately excludes plex_token_encrypted and every internal mapping id.
    """

    id: int
    username: str
    email: str | None
    avatar_url: str | None
    role: Role
    locale: str
    can_request: bool

    @classmethod
    def of(cls, user: User) -> PublicUser:
        return cls(
            id=user.id or 0,
            username=user.username,
            email=user.email,
            avatar_url=user.avatar_url,
            role=user.role,
            locale=user.locale,
            # Requests need a usable Plex token to write to the watchlist, and
            # the owner can revoke request privileges per user.
            can_request=bool(user.plex_token_encrypted) and bool(user.can_request),
        )


class LocaleUpdate(BaseModel):
    locale: str


@router.post("/pin")
async def start_login(response: Response) -> dict:
    """Begin the Plex PIN flow and hand the browser somewhere to send the user."""
    try:
        pin = await plex_tv.create_pin()
    except IntegrationError as exc:
        raise map_integration_error(
            exc,
            fallback_error_code="plex_auth_failed",
            logger=log,
            log_context="Plex PIN creation failed",
        ) from exc

    if not pin.get("id") or not pin.get("code"):
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Plex returned an unusable PIN")

    response.set_cookie(
        PIN_COOKIE_NAME,
        issue_pin_cookie(int(pin["id"]), str(pin["code"])),
        max_age=600,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
    )
    return {
        "auth_url": build_auth_url(
            str(pin["code"]), f"{settings.public_url.rstrip('/')}/auth/callback"
        )
    }


@router.post("/claim", response_model=PublicUser)
async def claim_login(
    request: Request,
    response: Response,
) -> PublicUser:
    """Exchange an approved PIN for a hub session.

    Polled by the frontend after the Plex tab returns; 202 means "not yet".
    """
    pin = read_pin_cookie(request.cookies.get(PIN_COOKIE_NAME))
    if pin is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No login in progress")

    pin_id, code = pin
    with scoped_deadline(12.0):
        try:
            token = await plex_tv.check_pin(pin_id, code)
        except IntegrationError as exc:
            raise map_integration_error(
                exc,
                fallback_error_code="plex_auth_failed",
                logger=log,
                log_context="Plex PIN claim failed",
            ) from exc

        if not token:
            # Still waiting on the user to approve in the Plex tab.
            raise HTTPException(status.HTTP_202_ACCEPTED, "Waiting for Plex approval")

        try:
            account = await plex_tv.get_account(token)
        except IntegrationError as exc:
            raise map_integration_error(
                exc,
                fallback_error_code="plex_auth_failed",
                logger=log,
                log_context="Plex account lookup failed",
            ) from exc
        if not account.get("plex_uuid"):
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Plex returned no account")

        def _load_existing_user(session: Session) -> tuple[str | None, str]:
            existing_user = session.exec(
                select(User).where(User.plex_uuid == account["plex_uuid"])
            ).first()
            existing_pid = existing_user.pulsarr_user_id if existing_user else None
            username = account["username"] or (
                existing_user.username if existing_user else "Unknown"
            )
            return existing_pid, username

        decision, (existing_pulsarr_user_id, lookup_username) = await asyncio.gather(
            authorise(account, token),
            run_db(_load_existing_user),
        )
        if decision.get("upstream_error"):
            # upstream_error is built from IntegrationError.public_message only.
            detail = f"Unable to verify server access right now: {decision['upstream_error']}"
            log_context = f"Authorisation backends unavailable for {account.get('username')}"
            primary_exc = decision.get("upstream_exception")
            if isinstance(primary_exc, IntegrationError):
                raise map_integration_error(
                    primary_exc,
                    fallback_error_code="plex_auth_failed",
                    fallback_detail=detail,
                    maintenance_detail=detail,
                    breaker_detail=detail,
                    logger=log,
                    log_context=log_context,
                ) from primary_exc
            log.warning("%s: %s", log_context, decision["upstream_error"])
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="plex_auth_failed",
                detail=detail,
            )
        if not decision["allowed"]:
            log.info("Rejected login for %s: %s", account.get("username"), decision["reason"])
            raise HTTPException(
                status.HTTP_403_FORBIDDEN,
                "This Plex account does not have access to the server. "
                "Ask the owner for an invite first.",
            )

        resolved_pulsarr_user_id: str | None = existing_pulsarr_user_id
        if pulsarr.configured and not resolved_pulsarr_user_id:
            budget = remaining_deadline(default=2.5)
            pulsarr_timeout = min(2.5, budget if budget is not None else 2.5)
            if pulsarr_timeout >= 0.25:
                try:
                    record = await asyncio.wait_for(
                        pulsarr.find_user(lookup_username, account["plex_uuid"]),
                        timeout=pulsarr_timeout,
                    )
                    if record and record.get("id") is not None:
                        resolved_pulsarr_user_id = str(record["id"])
                except TimeoutError:
                    log.info(
                        "Deferred Pulsarr user mapping for %s (claim deadline budget %.2fs)",
                        lookup_username,
                        pulsarr_timeout,
                    )
                except ServiceMaintenanceError as exc:
                    log.info(
                        "Skipped Pulsarr user mapping for %s (maintenance mode): %s",
                        lookup_username,
                        exc,
                    )
                except CircuitBreakerOpenError as exc:
                    log.info(
                        "Skipped Pulsarr user mapping for %s (circuit breaker open): %s",
                        lookup_username,
                        exc,
                    )
                except Exception as exc:  # noqa: BLE001 - non-fatal mapping
                    log.warning("Could not map %s onto a Pulsarr user: %s", lookup_username, exc)

    def _upsert_user(session: Session) -> tuple[int | None, str, PublicUser]:
        user = session.exec(
            select(User).where(User.plex_uuid == account["plex_uuid"])
        ).first()

        if user is None:
            user = User(
                plex_uuid=account["plex_uuid"],
                plex_user_id=account["plex_user_id"],
                username=account["username"] or "Unknown",
                locale=settings.default_locale,
            )
            session.add(user)

        # Refresh identity on every login; usernames and avatars change.
        user.username = account["username"] or user.username
        user.email = account.get("email") or user.email
        user.avatar_url = account.get("avatar_url") or user.avatar_url
        user.plex_user_id = account["plex_user_id"]
        user.role = Role.ADMIN if decision["is_admin"] else Role.USER
        user.last_seen_at = utcnow()
        if decision["tautulli_user_id"]:
            user.tautulli_user_id = decision["tautulli_user_id"]

        # Needed to add items to this user's own watchlist, which is Pulsarr's
        # only input. Encrypted at rest; never returned by any endpoint.
        user.plex_token_encrypted = encrypt_token(token)

        if resolved_pulsarr_user_id and not user.pulsarr_user_id:
            user.pulsarr_user_id = resolved_pulsarr_user_id

        session.add(user)
        session.commit()
        session.refresh(user)
        return user.id, user.username, PublicUser.of(user)

    user_id, user_username, public_user = await run_db(_upsert_user)

    response.delete_cookie(PIN_COOKIE_NAME)
    response.set_cookie(
        COOKIE_NAME,
        issue_session(user_id),  # type: ignore[arg-type]
        max_age=SESSION_MAX_AGE,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
    )
    log.info("Signed in %s (%s)", user_username, decision["reason"])
    return public_user


@router.get("/me", response_model=PublicUser)
def me(user: User = Depends(get_current_user)) -> PublicUser:
    return PublicUser.of(user)


@router.patch("/me", response_model=PublicUser)
def update_me(
    payload: LocaleUpdate,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> PublicUser:
    if payload.locale not in {"el", "en"}:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Unsupported locale")
    db_user = session.get(User, user.id)
    if db_user is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED, "Session no longer valid"
        )
    db_user.locale = payload.locale
    session.add(db_user)
    session.commit()
    session.refresh(db_user)
    return PublicUser.of(db_user)


@router.post("/logout")
def logout(response: Response) -> dict:
    response.delete_cookie(COOKIE_NAME)
    return {"status": "signed out"}
