"""Maintainerr — upcoming media expirations ("Leaving Soon") and exclusions."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from app.config import settings
from app.integrations.base import TTL_QUERY, IntegrationError, ServiceClient, async_ttl_cache
from app.integrations.plex import plex

log = logging.getLogger(__name__)


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


class MaintainerrClient(ServiceClient):
    name = "maintainerr"

    def __init__(self) -> None:
        super().__init__(settings.maintainerr_url)

    async def healthcheck(self) -> Any:
        return await self.get("/api/app/status")

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_leaving_soon(self) -> list[dict[str, Any]]:
        """Active Maintainerr items scheduled for automatic deletion, soonest first."""
        if not self.configured:
            return []

        collections = await self.get("/api/collections")
        if not isinstance(collections, list):
            return []

        now = datetime.now(timezone.utc)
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
            return []

        if plex.configured:
            sem = asyncio.Semaphore(8)

            async def _fetch_metadata(rating_key: str) -> dict | None:
                async with sem:
                    return await plex.get_metadata(rating_key)

            metas = await asyncio.gather(
                *(_fetch_metadata(entry["media_server_id"]) for entry in pending),
                return_exceptions=True,
            )
            for entry, meta in zip(pending, metas, strict=True):
                if isinstance(meta, dict):
                    entry["title"] = meta.get("title") or f"Plex #{entry['media_server_id']}"
                    entry["year"] = meta.get("year")
                    entry["media_type"] = meta.get("media_type") or entry["media_type"]
                else:
                    entry["title"] = f"Plex #{entry['media_server_id']}"
                    entry["year"] = None
        else:
            for entry in pending:
                entry["title"] = f"Plex #{entry['media_server_id']}"
                entry["year"] = None

        pending.sort(key=lambda x: (x["days_left"], x.get("title") or ""))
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
