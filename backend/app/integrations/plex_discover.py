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
import time
from collections.abc import Callable
from typing import Any

import httpx

from app.integrations.base import (
    EXTERNAL_PROBE_TIMEOUT,
    TTL_METADATA,
    TTL_QUERY,
    IntegrationError,
    ServiceClient,
    async_ttl_cache,
    build_timeout,
    format_transport_error,
)
from app.redaction import sanitize_error_message
from app.integrations.plex import PLEX_DISCOVER, plex_client_headers

log = logging.getLogger(__name__)

_SEARCH_TYPES = {"movie": "movies", "show": "tv"}
# Keep watchlist mutations (up to 3 connect attempts + 10s read) strictly under
# the frontend's 15s DEFAULT_TIMEOUT_MS window.
WATCHLIST_MUTATION_DEADLINE_SECONDS = 12.0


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


def _parse_discover_items(
    payload: dict[str, Any] | None,
    *,
    default_media_type: str | None = None,
    limit: int | None = None,
) -> list[dict]:
    """Extract normalized, deduplicated Discover items from a Plex payload."""
    if limit is not None and limit <= 0:
        return []

    container = (payload or {}).get("MediaContainer") or {}
    results: list[dict] = []
    seen: set[str] = set()

    for item in _iter_metadata(container):
        item_type = item.get("type")
        if item_type not in {"movie", "show"}:
            if default_media_type is None:
                continue
            item_type = default_media_type

        rating_key = item.get("ratingKey") or _rating_key_from_guid(item.get("guid"))
        if not rating_key:
            continue
        rating_key_str = str(rating_key)
        if rating_key_str in seen:
            continue
        seen.add(rating_key_str)

        results.append(
            {
                "title": item.get("title"),
                "year": item.get("year"),
                "media_type": item_type,
                "rating_key": rating_key_str,
                "guid": item.get("guid"),
                "summary": (item.get("summary") or "")[:300],
                "thumb": item.get("thumb"),
            }
        )
        if limit is not None and len(results) >= limit:
            break

    return results


class PlexDiscoverClient(ServiceClient):
    name = "plex-discover"

    def __init__(self) -> None:
        super().__init__(PLEX_DISCOVER)

    @property
    def configured(self) -> bool:
        return True  # Discover is a public Plex service; only a user token is needed.

    async def healthcheck(self) -> Any:
        """Lightweight network reachability check against Discover without a user token."""
        base = self._require()
        try:
            response = await self._send(
                "GET",
                f"{base}/",
                headers=plex_client_headers(),
                timeout=EXTERNAL_PROBE_TIMEOUT,
                max_attempts=1,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code >= 500:
            detail = sanitize_error_message(response.text[:4000])
            msg = (
                f"HTTP {response.status_code}: {detail}"
                if detail
                else f"HTTP {response.status_code}"
            )
            raise IntegrationError(
                self.name,
                msg,
                status_code=response.status_code,
            )
        return True

    @async_ttl_cache(ttl=TTL_METADATA)
    async def _search_cached(
        self,
        query: str,
        user_token: str,
        search_types: str,
        limit: int,
    ) -> list[dict]:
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

        return _parse_discover_items(payload, limit=limit)

    async def search(
        self,
        query: str,
        user_token: str,
        *,
        media_type: str | None = None,
        limit: int = 6,
    ) -> list[dict]:
        """Resolve a free-text title to Discover items the watchlist can accept."""
        normalized_query = query.strip().lower()
        search_types = (
            _SEARCH_TYPES.get(media_type, "movies,tv") if media_type else "movies,tv"
        )
        results = await self._search_cached(normalized_query, user_token, search_types, limit)
        return [dict(item) for item in results]

    search.cache_clear = _search_cached.cache_clear  # type: ignore[attr-defined]
    search.cache_get = _search_cached.cache_get  # type: ignore[attr-defined]
    search.cache_has = _search_cached.cache_has  # type: ignore[attr-defined]
    search.cache_set = _search_cached.cache_set  # type: ignore[attr-defined]

    def _clear_watchlist_cache(self) -> None:
        if hasattr(self.get_watchlist, "cache_clear"):
            self.get_watchlist.cache_clear()
        else:
            self._get_watchlist_cached.cache_clear()

    async def _mutate_watchlist(
        self,
        action_path: str,
        rating_key: str,
        user_token: str,
        *,
        is_idempotent: Callable[[httpx.Response], bool],
        idempotent_log_message: str,
    ) -> bool:
        base = self._require()
        deadline = time.monotonic() + WATCHLIST_MUTATION_DEADLINE_SECONDS
        try:
            response = await self._send(
                "PUT",
                f"{base}{action_path}",
                params={"ratingKey": rating_key},
                headers=plex_client_headers(user_token),
                timeout=build_timeout(10.0),
                connect_only_retries=True,
                deadline=deadline,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code < 300:
            self._clear_watchlist_cache()
            return True
        if is_idempotent(response):
            log.info(idempotent_log_message, rating_key)
            self._clear_watchlist_cache()
            return True

        detail = sanitize_error_message(response.text[:4000])
        msg = f"HTTP {response.status_code}: {detail}" if detail else f"HTTP {response.status_code}"
        raise IntegrationError(
            self.name,
            msg,
            status_code=response.status_code,
        )

    async def add_to_watchlist(self, rating_key: str, user_token: str) -> bool:
        """Add one Discover item to the calling user's watchlist.

        Plex answers 400 for an item already on the list, which we treat as
        success — the user's intent is satisfied either way.
        """
        return await self._mutate_watchlist(
            "/actions/addToWatchlist",
            rating_key,
            user_token,
            is_idempotent=lambda resp: resp.status_code == 400 and "already" in resp.text.lower(),
            idempotent_log_message="Watchlist item %s was already present",
        )

    async def remove_from_watchlist(self, rating_key: str, user_token: str) -> bool:
        """Remove one Discover item from the calling user's watchlist."""
        return await self._mutate_watchlist(
            "/actions/removeFromWatchlist",
            rating_key,
            user_token,
            is_idempotent=lambda resp: resp.status_code in {400, 404},
            idempotent_log_message="Watchlist item %s was not present or already removed",
        )

    @async_ttl_cache(ttl=TTL_QUERY)
    async def _get_watchlist_cached(self, user_token: str, limit: int) -> list[dict]:
        payload = await self.request(
            "GET",
            "/library/sections/watchlist/all",
            params={"includeMetadata": 1, "limit": limit},
            headers=plex_client_headers(user_token),
        )
        return _parse_discover_items(payload, default_media_type="movie")

    async def get_watchlist(self, user_token: str, *, limit: int = 50) -> list[dict]:
        """Fetch items currently on the user's Plex Watchlist."""
        results = await self._get_watchlist_cached(user_token, limit)
        return [dict(item) for item in results]

    get_watchlist.cache_clear = _get_watchlist_cached.cache_clear  # type: ignore[attr-defined]
    get_watchlist.cache_get = _get_watchlist_cached.cache_get  # type: ignore[attr-defined]
    get_watchlist.cache_has = _get_watchlist_cached.cache_has  # type: ignore[attr-defined]
    get_watchlist.cache_set = _get_watchlist_cached.cache_set  # type: ignore[attr-defined]


plex_discover = PlexDiscoverClient()
