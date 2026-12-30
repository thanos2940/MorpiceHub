"""Maintainerr — upcoming media expirations ("Leaving Soon") and exclusions."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, overload

from app.config import settings
from app.integrations.base import (
    TTL_QUERY,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
    sanitize_error_message,
    scoped_deadline,
)
from app.integrations.plex import plex
from app.resilience import run_bounded_batch

log = logging.getLogger(__name__)


@dataclass(slots=True)
class LeavingSoonResult:
    """Result of a fault-isolated Maintainerr Leaving Soon lookup."""

    items: list[dict[str, Any]]
    enriched: bool = True
    plex_status: Literal["ok", "maintenance", "degraded", "unconfigured"] = "ok"
    plex_error: str | None = None
    plex_exception: Exception | None = None


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
    except ValueError:
        return None


def _read_cached_plex_metadata(rating_keys: list[str]) -> dict[str, dict[str, Any]]:
    """Read any valid unexpired entries from Plex's metadata TTL cache without HTTP calls."""
    get_metadata = getattr(plex, "get_metadata", None)
    cache_get = getattr(get_metadata, "cache_get", None)
    if not callable(cache_get):
        return {}
    cached_by_key: dict[str, dict[str, Any]] = {}
    for key in rating_keys:
        if key in cached_by_key:
            continue
        cached = cache_get(plex, key)
        if isinstance(cached, dict):
            cached_by_key[key] = cached
    return cached_by_key


def _apply_plex_metadata(
    pending: list[dict[str, Any]],
    metadata_by_key: dict[str, dict[str, Any]],
    *,
    mark_degraded: bool = False,
) -> bool:
    """Populate title/year/media_type from metadata map with Plex #<id> fallback.

    Returns True when every item received a Plex metadata entry, False if any fell back.
    """
    all_resolved = True
    for entry in pending:
        ms_id = entry["media_server_id"]
        meta = metadata_by_key.get(ms_id)
        if isinstance(meta, dict):
            entry["title"] = meta.get("title") or f"Plex #{ms_id}"
            entry["year"] = meta.get("year")
            entry["media_type"] = meta.get("media_type") or entry["media_type"]
        else:
            all_resolved = False
            entry["title"] = f"Plex #{ms_id}"
            entry["year"] = None
            if mark_degraded:
                entry["plex_enrichment_degraded"] = True
    pending.sort(key=lambda x: (x["days_left"], x.get("title") or ""))
    return all_resolved


class MaintainerrClient(ServiceClient):
    name = "maintainerr"

    def __init__(self) -> None:
        super().__init__(settings.maintainerr_url)

    async def healthcheck(self) -> Any:
        return await self.get("/api/app/status")

    @async_ttl_cache(ttl=TTL_QUERY)
    async def _fetch_leaving_soon_raw(self) -> list[dict[str, Any]]:
        """Fetch raw active Maintainerr items scheduled for deletion (cached 30s).

        Only Maintainerr collection data is cached here; Plex metadata enrichment
        is applied outside this cache so fallback titles never poison the cache.
        """
        if not self.configured:
            return []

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
        return pending

    async def get_leaving_soon_with_status(self) -> LeavingSoonResult:
        """Fetch Maintainerr Leaving Soon items with fault-isolated Plex metadata enrichment.

        Maintainerr failures or maintenance propagate to the caller. Plex maintenance,
        open circuit breaker, or runtime errors are isolated: cached Plex metadata is
        reused where available, uncached items fall back to ``Plex #<id>``, and Plex
        status is reported in the returned ``LeavingSoonResult``.
        """
        raw_items = await self._fetch_leaving_soon_raw()
        if not raw_items:
            return LeavingSoonResult(
                items=[],
                enriched=True,
                plex_status="ok" if plex.configured else "unconfigured",
            )

        # Shallow-copy cached raw entries so enrichment never mutates the TTL cache.
        pending = [dict(entry) for entry in raw_items]
        rating_keys = [entry["media_server_id"] for entry in pending]

        if not plex.configured:
            _apply_plex_metadata(pending, {})
            return LeavingSoonResult(
                items=pending,
                enriched=False,
                plex_status="unconfigured",
            )

        unavailable_reason = getattr(plex, "unavailable_reason", None)
        reason = unavailable_reason() if callable(unavailable_reason) else None
        if reason == "maintenance":
            exc: Exception = ServiceMaintenanceError(plex.name)
            log.debug("Maintainerr Plex metadata lookup skipped (maintenance mode)")
            cached = _read_cached_plex_metadata(rating_keys)
            all_cached = _apply_plex_metadata(pending, cached, mark_degraded=True)
            return LeavingSoonResult(
                items=pending,
                enriched=all_cached,
                plex_status="maintenance",
                plex_exception=exc,
            )
        if reason == "circuit_breaker_open":
            exc = plex._breaker_open_error(plex.breaker.retry_after())
            log.debug(
                "Maintainerr Plex metadata lookup skipped (circuit breaker open): %s",
                exc,
            )
            cached = _read_cached_plex_metadata(rating_keys)
            all_cached = _apply_plex_metadata(pending, cached, mark_degraded=True)
            return LeavingSoonResult(
                items=pending,
                enriched=all_cached,
                plex_status="degraded",
                plex_error=sanitize_error_message(exc),
                plex_exception=exc,
            )

        get_metadata_batch = getattr(plex, "get_metadata_batch", None)
        if callable(get_metadata_batch):
            try:
                with scoped_deadline(8.0):
                    metadata_by_key = await get_metadata_batch(rating_keys)
            except ServiceMaintenanceError as exc:
                log.debug("Maintainerr Plex metadata lookup interrupted (maintenance mode)")
                cached = _read_cached_plex_metadata(rating_keys)
                all_cached = _apply_plex_metadata(pending, cached, mark_degraded=True)
                return LeavingSoonResult(
                    items=pending,
                    enriched=all_cached,
                    plex_status="maintenance",
                    plex_exception=exc,
                )
            except (CircuitBreakerOpenError, IntegrationError) as exc:
                cached = _read_cached_plex_metadata(rating_keys)
                all_cached = _apply_plex_metadata(pending, cached, mark_degraded=True)
                return LeavingSoonResult(
                    items=pending,
                    enriched=all_cached,
                    plex_status="degraded",
                    plex_error=sanitize_error_message(exc),
                    plex_exception=exc,
                )
            _apply_plex_metadata(pending, metadata_by_key)
            return LeavingSoonResult(items=pending, enriched=True, plex_status="ok")

        async def _fetch_metadata(entry: dict[str, Any]) -> dict | None:
            return await plex.get_metadata(entry["media_server_id"])

        with scoped_deadline(8.0):
            outcome = await run_bounded_batch(
                pending,
                _fetch_metadata,
                concurrency=8,
            )
        metadata_by_key = _read_cached_plex_metadata(rating_keys)
        for item_outcome in outcome.items:
            if item_outcome.ok and isinstance(item_outcome.value, dict):
                metadata_by_key[item_outcome.item["media_server_id"]] = item_outcome.value

        if outcome.aborted and outcome.aborted_by is not None:
            aborted_exc = outcome.aborted_by
            log.debug(
                "Maintainerr Plex metadata lookup aborted after %d/%d item(s): %s",
                len(outcome.succeeded),
                len(pending),
                aborted_exc,
            )
            all_resolved = _apply_plex_metadata(pending, metadata_by_key, mark_degraded=True)
            if isinstance(aborted_exc, ServiceMaintenanceError):
                return LeavingSoonResult(
                    items=pending,
                    enriched=all_resolved,
                    plex_status="maintenance",
                    plex_exception=aborted_exc,
                )
            return LeavingSoonResult(
                items=pending,
                enriched=all_resolved,
                plex_status="degraded",
                plex_error=sanitize_error_message(aborted_exc),
                plex_exception=aborted_exc,
            )

        if not outcome.succeeded:
            first_integration_error = next(
                (
                    item_outcome.error
                    for item_outcome in outcome.errors
                    if isinstance(item_outcome.error, IntegrationError)
                ),
                None,
            )
            if first_integration_error is not None:
                all_resolved = _apply_plex_metadata(pending, metadata_by_key, mark_degraded=True)
                if isinstance(first_integration_error, ServiceMaintenanceError):
                    return LeavingSoonResult(
                        items=pending,
                        enriched=all_resolved,
                        plex_status="maintenance",
                        plex_exception=first_integration_error,
                    )
                return LeavingSoonResult(
                    items=pending,
                    enriched=all_resolved,
                    plex_status="degraded",
                    plex_error=sanitize_error_message(first_integration_error),
                    plex_exception=first_integration_error,
                )

        _apply_plex_metadata(pending, metadata_by_key)
        return LeavingSoonResult(items=pending, enriched=True, plex_status="ok")

    @overload
    async def get_leaving_soon(
        self,
        *,
        fault_isolated: Literal[False] = False,
        allow_plex_fallback: bool = False,
    ) -> list[dict[str, Any]]: ...

    @overload
    async def get_leaving_soon(
        self,
        *,
        fault_isolated: Literal[True],
        allow_plex_fallback: bool = False,
    ) -> LeavingSoonResult: ...

    async def get_leaving_soon(
        self,
        *,
        fault_isolated: bool = False,
        allow_plex_fallback: bool = False,
    ) -> list[dict[str, Any]] | LeavingSoonResult:
        """Active Maintainerr items scheduled for automatic deletion, soonest first.

        By default (strict mode), Plex maintenance or outages raise so title-dependent
        callers (assistant rescue matching, watchdog alerts) never act on placeholder
        titles. Pass ``fault_isolated=True`` to receive a ``LeavingSoonResult`` with
        items and Plex status, or ``allow_plex_fallback=True`` to return fallback items
        directly without raising on Plex errors.
        """
        result = await self.get_leaving_soon_with_status()
        if fault_isolated:
            return result
        if result.plex_exception is not None and not allow_plex_fallback:
            raise result.plex_exception
        return result.items

    get_leaving_soon.cache_clear = _fetch_leaving_soon_raw.cache_clear  # type: ignore[attr-defined]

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
        if hasattr(self._fetch_leaving_soon_raw, "cache_clear"):
            self._fetch_leaving_soon_raw.cache_clear()
        return {"ok": True, "media_server_id": ms_id, "collection_id": coll_id}


maintainerr = MaintainerrClient()
