"""FastAPI dependencies for resolving the caller."""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request, status

from app.db import open_session
from app.models import Role, User
from app.security import COOKIE_NAME, read_session


def _load_user_snapshot(user_id: int) -> User | None:
    """Load a detached User snapshot in a short-lived session.

    Closing the session before returning ensures the SQLite QueuePool
    connection is released before route handlers await upstream services.
    """
    with open_session() as session:
        user = session.get(User, user_id)
        if user is not None:
            session.expunge(user)
        return user


def get_current_user(request: Request) -> User:
    """Resolve the signed session cookie to a User row.

    Everything the agent does is scoped by this identity. No route and no tool
    accepts a user id from the client or the model — it is only ever read here.
    """
    user_id = read_session(request.cookies.get(COOKIE_NAME))
    if user_id is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Not signed in"
        )

    user = _load_user_snapshot(user_id)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Session no longer valid"
        )
    return user


def get_current_user_detached(request: Request) -> User:
    """Alias for `get_current_user`, which already loads a detached User snapshot."""
    return get_current_user(request)


def get_optional_user(request: Request) -> User | None:
    """For endpoints that work signed-out, such as the guides index."""
    user_id = read_session(request.cookies.get(COOKIE_NAME))
    if user_id is None:
        return None
    return _load_user_snapshot(user_id)


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != Role.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Owner access required"
        )
    return user
