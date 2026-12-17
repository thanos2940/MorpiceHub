"""Liveness and integration-configuration reporting."""

from fastapi import APIRouter

from app import __version__
from app.config import settings

router = APIRouter(tags=["health"])


@router.get("/health")
async def health() -> dict:
    """Cheap liveness probe — no upstream calls, safe for Docker healthchecks.

    Reports which integrations have credentials configured, not whether they
    currently respond; use /api/status/integrations for reachability.
    """
    return {
        "status": "ok",
        "version": __version__,
        "integrations": settings.integration_status(),
    }


@router.get("/config")
async def public_config() -> dict:
    """The handful of settings the SPA needs before it can render.

    Deliberately public and deliberately small: an app name, who to contact,
    and a Discord invite that is a public link by definition.
    """
    return {
        "app_name": settings.app_name,
        "owner_name": settings.owner_display_name,
        "discord_invite_url": settings.discord_invite_url,
        "discord_configured": bool(settings.discord_webhook_url),
        "default_locale": settings.default_locale,
    }
