"""Maintainerr — upcoming media expirations ("Leaving Soon") and exclusions."""

from __future__ import annotations

import logging
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from app.config import settings
from app.integrations.base import (
    TTL_QUERY,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    scoped_request_deadline,
)
from app.integrations.plex import plex
from app.resilience import run_bounded_batch

log = logging.getLogger(__name__)

# Shared monotonic deadline for Maintainerr collections + Plex metadata lookup
# so /requests/leaving-soon finishes strictly below the 15s frontend timeout.
MAINTAINERR_LEAVING_SOON_DEADLINE_SECONDS = 12.0


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
    except ValueError:
        return None


class MaintainerrClient(ServiceClient):
    name = "maintainerr"

    def __init__(self) -> None:
        super().__init__(settings.maintainerr_url)
        self._leaving_soon_cache: tuple[float, list[dict[str, Any]]] | None = None

        async def _get_leaving_soon(*, allow_plex_fallback: bool = False) -> list[dict[str, Any]]:
            return await self._get_leaving_soon_impl(allow_plex_fallback=allow_plex_fallback)

        _get_leaving_soon.cache_clear = self._clear_leaving_soon_cache  # type: ignore[attr-defined]
        self.get_leaving_soon = _get_leaving_soon  # type: ignore[method-assign]

    def _clear_leaving_soon_cache(self) -> None:
        self._leaving_soon_cache = None

    async def healthcheck(self) -> Any:
        return await self.get("/api/app/status")

    async def _get_leaving_soon_impl(
        self, *, allow_plex_fallback: bool = False
    ) -> list[dict[str, Any]]:
        """Active Maintainerr items scheduled for automatic deletion, soonest first.

        When ``allow_plex_fallback=True``, Plex metadata enrichment is optional:
        if Plex is in maintenance, its circuit breaker is open, or metadata calls
        fail, Maintainerr items are still returned with fallback titles
        (``Plex #<id>``) and the degraded result is NOT cached so recovery
        immediately restores real titles.
        """
        if not self.configured:
            return []

        cached = self._leaving_soon_cache
        if cached is not None and (time.monotonic() - cached[0]) < TTL_QUERY:
            return [dict(item) for item in cached[1]]

        with scoped_request_deadline(MAINTAINERR_LEAVING_SOON_DEADLINE_SECONDS) as deadline:
            collections = await self.get("/api/collections")
            if not isinstance(collections, list):
                return []

            now = datetime.now(UTC)
            pending: list[dict[str, Any]] = []
            for coll in collections:
                if not isinstance(coll, dict) or not coll.get("isActive"):
                    continue
                delete_after = int(coll.get("deleteAfterDays") or 0)
                if delete_after <= 0:
                    continue
                coll_id = coll.get("id")
                coll_title = coll.get("sortTitle") or coll.get("title") or ""
                coll_media_type = "movie" if coll.get("type") == 1 else "show"

                for item in coll.get("media") or []:
                    if not isinstance(item, dict):
                        continue
                    ms_id = str(item.get("mediaServerId") or "").strip()
                    if not ms_id:
                        continue
                    added_dt = _parse_iso(item.get("addDate"))
                    if added_dt is not None:
                        delete_dt = added_dt + timedelta(days=delete_after)
                        days_left = max(0, int(round((delete_dt - now).total_seconds() / 86400.0)))
                        delete_at = delete_dt.isoformat()
                    else:
                        days_left = delete_after
                        delete_at = None

                    image_path = item.get("image_path")
                    poster = (
                        f"https://image.tmdb.org/t/p/w342{image_path}"
                        if isinstance(image_path, str) and image_path.startswith("/")
                        else None
                    )
                    pending.append(
                        {
                            "collection_id": coll_id,
                            "collection_title": coll_title,
                            "media_server_id": ms_id,
                            "tmdb_id": item.get("tmdbId"),
                            "media_type": coll_media_type,
                            "days_left": days_left,
                            "delete_at": delete_at,
                            "poster": poster,
                            "plex_url": plex.build_plex_web_url(ms_id),
                        }
                    )

            if not pending:
                self._leaving_soon_cache = (time.monotonic(), [])
                return []

            plex_degraded = False
            if plex.configured:
                unavailable_reason = getattr(plex, "unavailable_reason", None)
                reason = unavailable_reason() if callable(unavailable_reason) else None
                if reason == "maintenance":
                    if not allow_plex_fallback:
                        log.debug("Maintainerr Plex metadata lookup skipped (maintenance mode)")
                        raise ServiceMaintenanceError(plex.name)
                    plex_degraded = True
                elif reason == "circuit_breaker_open":
                    if not allow_plex_fallback:
                        exc = plex._breaker_open_error(plex.breaker.retry_after())
                        log.debug(
                            "Maintainerr Plex metadata lookup skipped (circuit breaker open): %s",
                            exc,
                        )
                        raise exc
                    plex_degraded = True

                if plex_degraded:
                    log.debug(
                        "Maintainerr Plex metadata enrichment skipped (%s); serving fallback titles",
                        reason,
                    )
                    for entry in pending:
                        entry["title"] = f"Plex #{entry['media_server_id']}"
                        entry["year"] = None
                        entry["plex_enrichment_degraded"] = True
                else:
                    get_metadata_batch = getattr(plex, "get_metadata_batch", None)
                    try:
                        if callable(get_metadata_batch):
                            metadata_by_key = await get_metadata_batch(
                                [entry["media_server_id"] for entry in pending]
                            )
                            for entry in pending:
                                meta = metadata_by_key.get(entry["media_server_id"])
                                if isinstance(meta, dict):
                                    entry["title"] = meta.get("title") or f"Plex #{entry['media_server_id']}"
                                    entry["year"] = meta.get("year")
                                    entry["media_type"] = meta.get("media_type") or entry["media_type"]
                                else:
                                    entry["title"] = f"Plex #{entry['media_server_id']}"
                                    entry["year"] = None
                        else:
                            async def _fetch_metadata(entry: dict[str, Any]) -> dict | None:
                                return await plex.get_metadata(entry["media_server_id"])

                            outcome = await run_bounded_batch(
                                pending,
                                _fetch_metadata,
                                concurrency=8,
                                deadline=deadline,
                            )
                            if outcome.aborted and outcome.aborted_by is not None:
                                if not allow_plex_fallback:
                                    log.debug(
                                        "Maintainerr Plex metadata lookup aborted after %d/%d item(s): %s",
                                        len(outcome.succeeded),
                                        len(pending),
                                        outcome.aborted_by,
                                    )
                                    raise outcome.aborted_by
                                plex_degraded = True
                            elif not outcome.succeeded:
                                first_integration_error = next(
                                    (
                                        item_outcome.error
                                        for item_outcome in outcome.errors
                                        if isinstance(item_outcome.error, IntegrationError)
                                    ),
                                    None,
                                )
                                if first_integration_error is not None:
                                    if not allow_plex_fallback:
                                        raise first_integration_error
                                    plex_degraded = True
                                elif outcome.skipped_count > 0:
                                    if not allow_plex_fallback:
                                        raise IntegrationError(
                                            plex.name,
                                            "request timed out: metadata batch deadline exceeded",
                                        )
                                    plex_degraded = True

                            for item_outcome in outcome.items:
                                entry = item_outcome.item
                                meta = item_outcome.value if item_outcome.ok else None
                                if isinstance(meta, dict):
                                    entry["title"] = meta.get("title") or f"Plex #{entry['media_server_id']}"
                                    entry["year"] = meta.get("year")
                                    entry["media_type"] = meta.get("media_type") or entry["media_type"]
                                else:
                                    entry["title"] = f"Plex #{entry['media_server_id']}"
                                    entry["year"] = None
                                    if plex_degraded:
                                        entry["plex_enrichment_degraded"] = True
                    except (ServiceMaintenanceError, CircuitBreakerOpenError, IntegrationError) as exc:
                        if not allow_plex_fallback:
                            raise
                        plex_degraded = True
                        log.debug(
                            "Maintainerr Plex metadata enrichment failed (%s); serving fallback titles",
                            exc,
                        )
                        for entry in pending:
                            entry.setdefault("title", f"Plex #{entry['media_server_id']}")
                            entry.setdefault("year", None)
                            entry["plex_enrichment_degraded"] = True
            else:
                for entry in pending:
                    entry["title"] = f"Plex #{entry['media_server_id']}"
                    entry["year"] = None

        pending.sort(key=lambda x: (x["days_left"], x.get("title") or ""))
        if not plex_degraded:
            self._leaving_soon_cache = (time.monotonic(), [dict(item) for item in pending])
        return pending

    async def rescue_item(self, media_server_id: str, collection_id: int) -> dict[str, Any]:
        """Exclude a media item from future Maintainerr deletions and remove it from the collection."""
        ms_id = str(media_server_id).strip()
        coll_id = int(collection_id)
        await self.post(
            "/api/rules/exclusion",
            json={"mediaServerId": ms_id, "collectionId": coll_id, "action": 0},
        )
        await self.request(
            "DELETE",
            "/api/collections/media",
            params={"mediaId": ms_id, "collectionId": str(coll_id)},
        )
        if hasattr(self.get_leaving_soon, "cache_clear"):
            self.get_leaving_soon.cache_clear()
        return {"ok": True, "media_server_id": ms_id, "collection_id": coll_id}


maintainerr = MaintainerrClient()
