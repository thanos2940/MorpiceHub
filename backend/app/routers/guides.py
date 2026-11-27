"""Tutorial browsing.

Readable without signing in: someone who has just been invited and cannot get
Plex working yet still needs the setup guide.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.auth.deps import get_optional_user, require_admin
from app.config import settings
from app.guides import get_guide, list_guides, load_guides, search_guides
from app.models import User

router = APIRouter(tags=["guides"])


def _locale(requested: str | None, user: User | None) -> str:
    if requested in {"el", "en"}:
        return requested
    if user is not None:
        return user.locale
    return settings.default_locale


@router.get("")
async def index(
    locale: str | None = Query(default=None),
    user: User | None = Depends(get_optional_user),
) -> dict:
    guides = list_guides(_locale(locale, user))
    return {"guides": [g.as_index_entry() for g in guides]}


@router.get("/search")
async def search(
    q: str = Query(min_length=2),
    locale: str | None = Query(default=None),
    user: User | None = Depends(get_optional_user),
) -> dict:
    results = search_guides(q, _locale(locale, user))
    return {"guides": [g.as_full() for g in results]}


@router.get("/{guide_id}")
async def detail(
    guide_id: str,
    locale: str | None = Query(default=None),
    user: User | None = Depends(get_optional_user),
) -> dict:
    guide = get_guide(guide_id, _locale(locale, user))
    if guide is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Guide not found")
    return guide.as_full()


@router.post("/reload")
async def reload(_: User = Depends(require_admin)) -> dict:
    """Re-read guides from disk without restarting the container."""
    guides = load_guides(force=True)
    return {"status": "reloaded", "documents": len(guides)}
