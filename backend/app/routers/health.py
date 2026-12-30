"""Liveness and integration-configuration reporting."""

from fastapi import APIRouter

from app import __version__
from app.config import settings
from app.supervisor import task_health

router = APIRouter(tags=["health"])


@router.get("/health")
def health() -> dict:
    """Cheap liveness probe — no upstream calls, safe for Docker healthchecks.

    Reports which integrations have credentials configured and whether
    supervised background tasks are fresh, not whether upstreams currently
    respond; use /api/status/integrations for reachability.
    """
    tasks = task_health.snapshot()
    return {
        "status": "ok",
        "version": __version__,
        "integrations": settings.integration_status(),
        "tasks": tasks,
        "tasks_healthy": all(entry["healthy"] for entry in tasks.values()),
    }


@router.get("/config")
def public_config() -> dict:
    """The handful of settings the SPA needs before it can render.

    Deliberately public and deliberately small: an app name, who to contact,
    and the default language.
    """
    return {
        "app_name": settings.app_name,
        "owner_name": settings.owner_display_name,
        "default_locale": settings.default_locale,
    }
