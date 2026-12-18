"""FastAPI dependencies for resolving the caller."""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request, status
from sqlmodel import Session

from app.db import engine, get_session
from app.models import Role, User
from app.security import COOKIE_NAME, read_session


def _resolve_user(request: Request, session: Session) -> User:
    user_id = read_session(request.cookies.get(COOKIE_NAME))
    if user_id is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Not signed in"
        )

    user = session.get(User, user_id)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Session no longer valid"
        )
    return user


def get_current_user(
    request: Request,
    session: Session = Depends(get_session),
) -> User:
    """Resolve the signed session cookie to a User row.

    Everything the agent does is scoped by this identity. No route and no tool
    accepts a user id from the client or the model — it is only ever read here.
    """
    return _resolve_user(request, session)


def get_current_user_detached(request: Request) -> User:
    """Resolve the signed session cookie using a short-lived SQLite session.

    Use on async routes that omit `Depends(get_session)` so no pooled SQLite
    connection is held open across external HTTP awaits.
    """
    with Session(engine, expire_on_commit=False) as session:
        return _resolve_user(request, session)


def get_optional_user(
    request: Request,
    session: Session = Depends(get_session),
) -> User | None:
    """For endpoints that work signed-out, such as the guides index."""
    user_id = read_session(request.cookies.get(COOKIE_NAME))
    if user_id is None:
        return None
    return session.get(User, user_id)


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != Role.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Owner access required"
        )
    return user
