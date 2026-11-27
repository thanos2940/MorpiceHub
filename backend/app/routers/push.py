"""Subscribing a device to notifications, and a test button."""

from __future__ import annotations

from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from app import push
from app.auth.deps import get_current_user
from app.db import get_session
from app.models import PushSubscription, User

router = APIRouter(prefix="/push", tags=["push"])


class SubscriptionKeys(BaseModel):
    p256dh: str = Field(min_length=40, max_length=200)
    auth: str = Field(min_length=10, max_length=100)


class SubscribeBody(BaseModel):
    endpoint: str = Field(min_length=10, max_length=1000)
    keys: SubscriptionKeys


class UnsubscribeBody(BaseModel):
    endpoint: str = Field(min_length=10, max_length=1000)


def _check_endpoint(endpoint: str) -> None:
    # Push services are always https and hosted by a known browser push provider;
    # rejecting arbitrary hosts prevents authenticated SSRF via push delivery.
    if not push.is_allowed_push_endpoint(endpoint):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "endpoint must be an https URL on a supported browser push service",
        )


@router.get("/key")
async def application_server_key() -> dict:
    """The public key a browser subscribes with."""
    return {"public_key": push.public_key()}


@router.post("/subscribe")
async def subscribe(
    body: SubscribeBody,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    _check_endpoint(body.endpoint)
    try:
        # Rejects keys that are not a P-256 point before anything is stored.
        push.encrypt(b"", body.keys.p256dh, body.keys.auth)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "invalid subscription keys") from exc

    existing = session.exec(
        select(PushSubscription).where(PushSubscription.endpoint == body.endpoint)
    ).first()
    if existing is None:
        existing = PushSubscription(
            user_id=user.id, endpoint=body.endpoint, p256dh=body.keys.p256dh, auth=body.keys.auth
        )
    else:
        # Same device, possibly a different account signed in on it now.
        existing.user_id = user.id
        existing.p256dh = body.keys.p256dh
        existing.auth = body.keys.auth
    session.add(existing)
    session.commit()
    return {"status": "subscribed"}


@router.post("/unsubscribe")
async def unsubscribe(
    body: UnsubscribeBody,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    row = session.exec(
        select(PushSubscription).where(
            PushSubscription.endpoint == body.endpoint, PushSubscription.user_id == user.id
        )
    ).first()
    if row is not None:
        session.delete(row)
        session.commit()
    return {"status": "unsubscribed"}


@router.post("/test")
async def send_test(user: User = Depends(get_current_user)) -> dict:
    """Send a notification to this user's devices, to see it arrive."""
    if not push.has_subscriptions(user.id):
        raise HTTPException(status.HTTP_409_CONFLICT, "no devices subscribed")
    return {"delivered": await push.notify_test(user.id)}
