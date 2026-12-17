"""Plex Discover — title resolution and watchlist writes.

This is the request path. Pulsarr's only input is the Plex watchlist, so
"please download X" becomes "add X to this user's watchlist", after which
Pulsarr applies the owner's routing rules, quotas and approvals untouched.

Every call here is made with the *user's own* token, so Plex itself enforces
that a user can only modify their own watchlist. There is no code path by which
one user's request can land on another's list.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from app.integrations.base import (
    IntegrationError,
    ServiceClient,
    build_timeout,
    format_transport_error,
)
from app.redaction import sanitize_error_message
from app.integrations.plex import PLEX_DISCOVER, plex_client_headers

log = logging.getLogger(__name__)

_SEARCH_TYPES = {"movie": "movies", "show": "tv"}


def _rating_key_from_guid(guid: str | None) -> str | None:
    """Discover guids look like `plex://movie/5d776b9...`; the key is the tail."""
    if not guid:
        return None
    return guid.rstrip("/").rsplit("/", 1)[-1] or None


def _iter_metadata(container: dict) -> list[dict]:
    """Discover has shipped several response shapes; accept all of them."""
    results: list[dict] = []

    for bucket in container.get("SearchResults") or []:
        for entry in bucket.get("SearchResult") or []:
            if metadata := entry.get("Metadata"):
                results.append(metadata)

    for entry in container.get("SearchResult") or []:
        if metadata := entry.get("Metadata"):
            results.append(metadata)

    results.extend(container.get("Metadata") or [])
    return results


class PlexDiscoverClient(ServiceClient):
    name = "plex-discover"

    def __init__(self) -> None:
        super().__init__(PLEX_DISCOVER)

    @property
    def configured(self) -> bool:
        return True  # Discover is a public Plex service; only a user token is needed.

    async def healthcheck(self) -> Any:
        return True

    async def search(
        self,
        query: str,
        user_token: str,
        *,
        media_type: str | None = None,
        limit: int = 6,
    ) -> list[dict]:
        """Resolve a free-text title to Discover items the watchlist can accept."""
        search_types = (
            _SEARCH_TYPES.get(media_type, "movies,tv") if media_type else "movies,tv"
        )
        payload = await self.request(
            "GET",
            "/library/search",
            params={
                "query": query,
                "limit": limit,
                "searchTypes": search_types,
                "searchProviders": "discover",
                "includeMetadata": 1,
            },
            headers=plex_client_headers(user_token),
        )

        container = (payload or {}).get("MediaContainer") or {}
        results = []
        seen: set[str] = set()

        for item in _iter_metadata(container):
            item_type = item.get("type")
            if item_type not in {"movie", "show"}:
                continue

            rating_key = item.get("ratingKey") or _rating_key_from_guid(item.get("guid"))
            if not rating_key or rating_key in seen:
                continue
            seen.add(rating_key)

            results.append(
                {
                    "title": item.get("title"),
                    "year": item.get("year"),
                    "media_type": item_type,
                    "rating_key": str(rating_key),
                    "guid": item.get("guid"),
                    "summary": (item.get("summary") or "")[:300],
                    "thumb": item.get("thumb"),
                }
            )
            if len(results) >= limit:
                break

        return results

    async def add_to_watchlist(self, rating_key: str, user_token: str) -> bool:
        """Add one Discover item to the calling user's watchlist.

        Plex answers 400 for an item already on the list, which we treat as
        success — the user's intent is satisfied either way.
        """
        base = self._require()
        try:
            response = await self._send(
                "PUT",
                f"{base}/actions/addToWatchlist",
                params={"ratingKey": rating_key},
                headers=plex_client_headers(user_token),
                timeout=build_timeout(10.0),
                connect_only_retries=True,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code < 300:
            return True
        if response.status_code == 400 and "already" in response.text.lower():
            log.info("Watchlist item %s was already present", rating_key)
            return True

        detail = sanitize_error_message(response.text[:4000])
        msg = f"HTTP {response.status_code}: {detail}" if detail else f"HTTP {response.status_code}"
        raise IntegrationError(
            self.name,
            msg,
            status_code=response.status_code,
        )

    async def remove_from_watchlist(self, rating_key: str, user_token: str) -> bool:
        """Remove one Discover item from the calling user's watchlist."""
        base = self._require()
        try:
            response = await self._send(
                "PUT",
                f"{base}/actions/removeFromWatchlist",
                params={"ratingKey": rating_key},
                headers=plex_client_headers(user_token),
                timeout=build_timeout(10.0),
                connect_only_retries=True,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code < 300:
            return True
        if response.status_code in {400, 404}:
            log.info("Watchlist item %s was not present or already removed", rating_key)
            return True

        detail = sanitize_error_message(response.text[:4000])
        msg = f"HTTP {response.status_code}: {detail}" if detail else f"HTTP {response.status_code}"
        raise IntegrationError(
            self.name,
            msg,
            status_code=response.status_code,
        )

    async def get_watchlist(self, user_token: str, *, limit: int = 50) -> list[dict]:
        """Fetch items currently on the user's Plex Watchlist."""
        payload = await self.request(
            "GET",
            "/library/sections/watchlist/all",
            params={"includeMetadata": 1, "limit": limit},
            headers=plex_client_headers(user_token),
        )
        container = (payload or {}).get("MediaContainer") or {}
        results = []
        seen: set[str] = set()
        for item in _iter_metadata(container):
            item_type = item.get("type")
            rating_key = item.get("ratingKey") or _rating_key_from_guid(item.get("guid"))
            if not rating_key or str(rating_key) in seen:
                continue
            seen.add(str(rating_key))
            results.append(
                {
                    "title": item.get("title"),
                    "year": item.get("year"),
                    "media_type": item_type if item_type in {"movie", "show"} else "movie",
                    "rating_key": str(rating_key),
                    "guid": item.get("guid"),
                    "summary": (item.get("summary") or "")[:300],
                    "thumb": item.get("thumb"),
                }
            )
        return results


plex_discover = PlexDiscoverClient()
