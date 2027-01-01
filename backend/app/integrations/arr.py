"""Radarr and Sonarr (*arr v3 API).

Kept in one module because they are the same API generation with the same auth,
pagination and queue semantics — only the noun changes (movie/series, tmdbId/
tvdbId). Splitting them would duplicate the shared half.

Lookup strategy matters for performance: rather than pulling the whole library
and filtering by title (megabytes on a large collection), we resolve the title
to an external id via `/lookup`, then ask for exactly that id. The lookup
endpoint also gives us the metadata needed to disambiguate "Dune" before any
write happens.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from typing import Any

from app.config import settings
from app.integrations.base import (
    TRANSIENT_SERVICE_ERRORS,
    TTL_METADATA,
    TTL_QUERY,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
    effective_request_deadline,
    log_integration_failure,
    scoped_request_deadline,
)
from app.integrations.download_health import (
    diagnose,
    diagnose_arr_record,
    queue_record_identity,
    reason_severity,
    select_worst_arr_record,
)
from app.resilience import run_bounded_batch

log = logging.getLogger(__name__)

ARR_TAG_SYNC_CONCURRENCY = 5
ARR_QUEUE_DELETE_CONCURRENCY = 5

# Shared monotonic deadline budgets for multi-step Arr workflows:
# - _add_or_search stays inside frontend's 45s MULTI_HOP_MUTATION_TIMEOUT_MS
# - blocklist_and_research stays inside frontend's 30s CONFIRM_DEFAULT_TIMEOUT_MS
# - ensure_library_searchable_tags bounds housekeeping_loop library tag passes
ARR_ADD_OR_SEARCH_DEADLINE_SECONDS = 35.0
ARR_BLOCKLIST_DEADLINE_SECONDS = 25.0
ARR_TAG_SYNC_DEADLINE_SECONDS = 60.0


class _TagSyncCount(int):
    """Integer count carrying partial-error metadata for watchdog outage tracking."""

    error_count: int
    first_error: BaseException | None

    def __new__(
        cls,
        value: int,
        *,
        error_count: int = 0,
        first_error: BaseException | None = None,
    ) -> _TagSyncCount:
        obj = super().__new__(cls, value)
        obj.error_count = error_count
        obj.first_error = first_error
        return obj

    @property
    def had_errors(self) -> bool:
        return self.error_count > 0


def _progress(record: dict) -> float:
    size = float(record.get("size") or 0)
    left = float(record.get("sizeleft") or 0)
    if size <= 0:
        return 0.0
    return round(max(0.0, min(100.0, (size - left) / size * 100)), 1)


def _queue_health_fields(record: dict[str, Any], media_type: str) -> dict[str, Any]:
    """Run Arr-only stuck diagnosis on a queue record and return chat-safe fields."""
    health = diagnose(
        identity=queue_record_identity(record, media_type),
        arr_record=record,
    )
    if not health:
        return {
            "stuck": False,
            "stuck_reason": None,
            "stuck_explanation": None,
            "needs_owner": False,
        }
    fields: dict[str, Any] = {
        "stuck": True,
        "stuck_reason": health["reason"],
        "stuck_explanation": health["message"],
        "needs_owner": bool(health["needs_owner"]),
    }
    if (seconds := health.get("stuck_for_seconds")) and seconds >= 3600:
        fields["stuck_for"] = f"{int(seconds) // 3600}h"
    return fields


def queue_status(record: dict) -> str:
    """Collapse *arr's status fields into something a user understands."""
    status = str(record.get("status") or "").strip().lower()
    tracked = str(record.get("trackedDownloadState") or "").strip().lower()
    tracked_status = str(record.get("trackedDownloadStatus") or "").strip().lower()
    error_message = str(record.get("errorMessage") or "").strip()

    if tracked_status in {"warning", "error"} or status in {"failed", "error"} or error_message:
        return "stalled"
    if status == "completed" or tracked in {"importpending", "importing"}:
        return "importing"
    if status in {"queued", "delay", "downloadclientunavailable"}:
        return "queued"
    if status == "paused":
        return "paused"
    if status in {"downloading", "warning"}:
        return "downloading"
    return status or "unknown"


def arr_poster(record: dict[str, Any] | None) -> str | None:
    """Extract the poster URL from a Radarr/Sonarr record."""
    if not record:
        return None
    for image in record.get("images") or ():
        if image.get("coverType") == "poster":
            url = image.get("remoteUrl") or image.get("url")
            if url:
                return url
    return record.get("remotePoster") or None


def classify_anime_tag(item: dict[str, Any], *, media_type: str) -> str:
    """Classify a Radarr/Sonarr item as 'anime' or 'non-anime'."""
    genres = {str(g).strip().lower() for g in (item.get("genres") or []) if g}
    if "anime" in genres:
        return "anime"
    mt = (media_type or "").strip().lower()
    if mt in {"show", "series"} and str(item.get("seriesType") or "").strip().lower() == "anime":
        return "anime"
    orig_lang = item.get("originalLanguage")
    lang_name = (
        str(orig_lang.get("name") or "").strip().lower()
        if isinstance(orig_lang, dict)
        else str(orig_lang or "").strip().lower()
    )
    if "animation" in genres and lang_name == "japanese":
        return "anime"
    return "non-anime"


class ArrClient(ServiceClient):
    """Shared behaviour for Radarr and Sonarr."""

    api_key: str | None = None
    id_field: str = "tmdbId"          # external id used by /lookup
    lookup_prefix: str = "tmdb"
    entity_path: str = "/api/v3/movie"
    entity_label: str = "Movie"
    media_type: str = "movie"
    item_id_key: str = "movie_id"
    external_id_key: str = "tmdb_id"
    search_command_name: str = "MoviesSearch"

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["X-Api-Key"] = self.api_key
        return headers

    async def healthcheck(self) -> Any:
        return await self.get("/api/v3/system/status")

    @async_ttl_cache(ttl=TTL_METADATA)
    async def lookup(self, term: str) -> list[dict]:
        """Search the metadata provider (TMDB/TVDB) — not the local library."""
        return await self.get(f"{self.entity_path}/lookup", params={"term": term}) or []

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_by_external_id(self, external_id: int) -> dict | None:
        """Fetch this item from the local library, or None if not added."""
        results = await self.get(self.entity_path, params={self.id_field: external_id})
        if isinstance(results, list) and results:
            return results[0]
        return None

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_queue(self) -> list[dict]:
        raise NotImplementedError

    async def get_library_items(self) -> list[dict]:
        raise NotImplementedError

    def _should_ensure_searchable_tag(self, item: dict[str, Any]) -> bool:
        return bool(item.get("monitored") or not item.get("hasFile"))

    def _clear_library_caches(self) -> None:
        if hasattr(self.get_by_external_id, "cache_clear"):
            self.get_by_external_id.cache_clear()
        if hasattr(self.get_queue, "cache_clear"):
            self.get_queue.cache_clear()
        if hasattr(self.get_calendar, "cache_clear"):
            self.get_calendar.cache_clear()
        for attr in ("get_library_movies", "get_library_series"):
            fn = getattr(self, attr, None)
            if fn is not None and hasattr(fn, "cache_clear"):
                fn.cache_clear()

    @async_ttl_cache(ttl=TTL_METADATA)
    async def get_root_folders(self) -> list[dict]:
        return await self.get("/api/v3/rootfolder") or []

    @async_ttl_cache(ttl=TTL_METADATA)
    async def get_quality_profiles(self) -> list[dict]:
        return await self.get("/api/v3/qualityprofile") or []

    @async_ttl_cache(ttl=TTL_METADATA)
    async def get_tags(self) -> list[dict]:
        """Fetch all tag definitions from /api/v3/tag."""
        return await self.get("/api/v3/tag") or []

    def _has_override(self, method_name: str, base_method: Any) -> bool:
        ov = self.__dict__.get(method_name)
        return (
            (ov is not None and getattr(ov, "__func__", ov) is not base_method)
            or getattr(type(self), method_name) is not base_method
        )

    async def get_user_tag_ids(self, username: str) -> set[int]:
        """Return all tag IDs matching pulsarr-user-<username> or pulsarr-<username>."""
        if not username:
            return set()
        u = username.strip().lower()
        if not u:
            return set()
        # Preserve compatibility when tests monkeypatch `get_tag_id_for_user` directly.
        if self._has_override("get_tag_id_for_user", ArrClient.get_tag_id_for_user):
            tag_id = await self.get_tag_id_for_user(username)
            return {int(tag_id)} if tag_id is not None else set()
        targets = {f"pulsarr-user-{u}", f"pulsarr-{u}"}
        ids: set[int] = set()
        for tag in await self.get_tags():
            label = str(tag.get("label", "")).strip().lower()
            if label in targets and tag.get("id") is not None:
                ids.add(int(tag["id"]))
        return ids

    async def get_user_tag_ids_map(self, usernames: Iterable[str]) -> dict[str, set[int]]:
        """Batch-resolve tag IDs for multiple usernames with a single get_tags() call.

        Returns a mapping keyed by normalized (stripped, lowercased) username.
        Preserves monkeypatch compatibility when tests override `get_user_tag_ids`
        or `get_tag_id_for_user` directly.
        """
        normalized: list[str] = []
        seen: set[str] = set()
        for raw in usernames:
            if not raw:
                continue
            u = raw.strip().lower()
            if u and u not in seen:
                seen.add(u)
                normalized.append(u)
        if not normalized:
            return {}

        if self._has_override("get_user_tag_ids", ArrClient.get_user_tag_ids):
            return {u: set(await self.get_user_tag_ids(u)) for u in normalized}

        if self._has_override("get_tag_id_for_user", ArrClient.get_tag_id_for_user):
            out: dict[str, set[int]] = {}
            for u in normalized:
                tag_id = await self.get_tag_id_for_user(u)
                out[u] = {int(tag_id)} if tag_id is not None else set()
            return out

        label_index: dict[str, set[int]] = {}
        for tag in await self.get_tags():
            tag_id = tag.get("id")
            if tag_id is None:
                continue
            label = str(tag.get("label", "")).strip().lower()
            if not label:
                continue
            label_index.setdefault(label, set()).add(int(tag_id))

        result: dict[str, set[int]] = {}
        for u in normalized:
            ids: set[int] = set()
            ids.update(label_index.get(f"pulsarr-user-{u}", ()))
            ids.update(label_index.get(f"pulsarr-{u}", ()))
            result[u] = ids
        return result

    async def get_tag_id_for_user(self, username: str) -> int | None:
        """Find the tag ID for pulsarr-user-<username> (preferred) or pulsarr-<username>."""
        if not username:
            return None
        u = username.strip().lower()
        if not u:
            return None
        preferred = f"pulsarr-user-{u}"
        legacy = f"pulsarr-{u}"
        legacy_id: int | None = None
        for tag in await self.get_tags():
            label = str(tag.get("label", "")).strip().lower()
            if label == preferred and tag.get("id") is not None:
                return int(tag["id"])
            if label == legacy and tag.get("id") is not None and legacy_id is None:
                legacy_id = int(tag["id"])
        return legacy_id

    async def get_category_tag_ids(self) -> dict[str, int]:
        """Return existing tag IDs for 'anime' and/or 'non-anime'."""
        out: dict[str, int] = {}
        for tag in await self.get_tags():
            label = str(tag.get("label", "")).strip().lower()
            if label in {"anime", "non-anime"} and tag.get("id") is not None:
                out[label] = int(tag["id"])
        return out

    async def ensure_searchable_tag(
        self,
        item: dict[str, Any],
        *,
        media_type: str,
        update_remote: bool = True,
        clear_caches: bool = True,
        category_tag_ids: dict[str, int] | None = None,
    ) -> bool:
        """Attach an existing 'anime' or 'non-anime' tag if neither is present."""
        cat_tags = (
            category_tag_ids
            if category_tag_ids is not None
            else await self.get_category_tag_ids()
        )
        if not cat_tags:
            return False
        current_tags = list(item.get("tags") or [])
        if set(current_tags) & set(cat_tags.values()):
            return False
        target_label = classify_anime_tag(item, media_type=media_type)
        tag_id = cat_tags.get(target_label)
        if tag_id is None:
            return False
        new_tags = list(dict.fromkeys([*current_tags, tag_id]))
        if update_remote and item.get("id"):
            payload = {**item, "tags": new_tags}
            await self.put(f"{self.entity_path}/{item['id']}", json=payload)
            item["tags"] = new_tags
            if clear_caches:
                self._clear_library_caches()
        else:
            item["tags"] = new_tags
        return True

    async def ensure_library_searchable_tags(self) -> int:
        """Ensure monitored or missing-file library items carry anime/non-anime tags."""
        reason = self.unavailable_reason()
        if reason == "not_configured":
            return 0
        if reason == "maintenance":
            raise ServiceMaintenanceError(self.name)
        if reason == "circuit_breaker_open":
            raise self._breaker_open_error(self.breaker.retry_after())

        with scoped_request_deadline(ARR_TAG_SYNC_DEADLINE_SECONDS) as deadline:
            cat_tags = await self.get_category_tag_ids()
            if not cat_tags:
                return 0
            items = await self.get_library_items()
            candidates = [
                item
                for item in (items or [])
                if isinstance(item, dict) and self._should_ensure_searchable_tag(item)
            ]
            if not candidates:
                return 0

            async def _tag_one(item: dict[str, Any]) -> int:
                changed = await self.ensure_searchable_tag(
                    item,
                    media_type=self.media_type,
                    update_remote=True,
                    clear_caches=False,
                    category_tag_ids=cat_tags,
                )
                return 1 if changed else 0

            outcome = await run_bounded_batch(
                candidates,
                _tag_one,
                concurrency=ARR_TAG_SYNC_CONCURRENCY,
                deadline=deadline,
            )

        for entry in outcome.errors:
            log.debug(
                "[%s] Failed to ensure searchable tag for %r (%s): %s",
                self.name,
                entry.item.get("title"),
                entry.item.get("id"),
                entry.error,
            )

        updated = sum(outcome.values)
        if updated:
            self._clear_library_caches()
        if outcome.aborted and outcome.aborted_by is not None:
            raise outcome.aborted_by
        if outcome.skipped_count > 0:
            log.debug(
                "[%s] Searchable tag sync stopped at deadline (%d item(s) updated, %d skipped)",
                self.name,
                updated,
                outcome.skipped_count,
            )
        if outcome.has_errors:
            first_error = outcome.errors[0].error
            if first_error is not None:
                log_integration_failure(
                    log,
                    f"Failed to ensure searchable tags for {len(outcome.errors)} item(s)",
                    first_error,
                    service=self.name,
                )
            if updated == 0 and first_error is not None:
                raise first_error
            return _TagSyncCount(
                updated,
                error_count=len(outcome.errors),
                first_error=first_error,
            )
        return updated

    async def _category_tags_for_candidate(
        self,
        candidate: dict[str, Any],
        *,
        media_type: str,
    ) -> list[int]:
        """Resolve anime/non-anime tag ID for a candidate when adding is enabled."""
        try:
            cat_tags = await self.get_category_tag_ids()
        except Exception as exc:  # noqa: BLE001 - best-effort category tag
            log_integration_failure(log, "Failed to fetch category tags", exc, service=self.name)
            if isinstance(exc, TRANSIENT_SERVICE_ERRORS):
                raise
            return []
        if not cat_tags:
            return []
        tag_id = cat_tags.get(classify_anime_tag(candidate, media_type=media_type))
        return [tag_id] if tag_id is not None else []

    async def delete_queue_item(
        self,
        queue_id: int,
        remove_from_client: bool = True,
        blocklist: bool = False,
    ) -> bool:
        """Delete an item from the queue and optionally remove/blocklist it."""
        params = {"removeFromClient": "true" if remove_from_client else "false"}
        if blocklist:
            params["blocklist"] = "true"
        try:
            await self.request(
                "DELETE",
                f"/api/v3/queue/{queue_id}",
                params=params,
            )
            if hasattr(self.get_queue, "cache_clear"):
                self.get_queue.cache_clear()
            return True
        except IntegrationError:
            raise
        except Exception as exc:
            log.warning("[%s] Failed to delete queue item %s: %s", self.name, queue_id, exc)
            return False

    async def _delete_queue_items_fallback(
        self,
        queue_ids: list[int],
        *,
        remove_from_client: bool = True,
        blocklist: bool = False,
        deleted_ids: list[int] | None = None,
        ignore_secondary_not_found: bool = False,
    ) -> bool:
        """Delete queue items via bounded parallel single-item deletes."""

        async def _delete_one(qid: int, *, ignore_not_found: bool = False) -> bool:
            try:
                if blocklist:
                    try:
                        result = await self.delete_queue_item(
                            qid, remove_from_client=remove_from_client, blocklist=True
                        )
                    except TypeError:
                        result = await self.delete_queue_item(
                            qid, remove_from_client=remove_from_client
                        )
                else:
                    result = await self.delete_queue_item(
                        qid, remove_from_client=remove_from_client
                    )
            except IntegrationError as exc:
                if ignore_not_found and exc.status_code == 404:
                    log.debug(
                        "[%s] Secondary queue item %s already removed (HTTP 404)",
                        self.name,
                        qid,
                    )
                    if deleted_ids is not None:
                        deleted_ids.append(qid)
                    return True
                raise
            if result is False:
                return False
            if deleted_ids is not None:
                deleted_ids.append(qid)
            return True

        remaining_ids = queue_ids
        ignore_remaining_not_found = ignore_secondary_not_found and len(queue_ids) > 1
        if ignore_remaining_not_found:
            # Delete the primary item first without ignoring 404; once removed,
            # sibling season-pack records sharing the same torrent may already
            # be cleared in Sonarr and return HTTP 404.
            try:
                primary_ok = await _delete_one(queue_ids[0], ignore_not_found=False)
            except IntegrationError:
                raise
            except Exception as exc:
                log.warning(
                    "[%s] Failed to delete queue item %s: %s",
                    self.name,
                    queue_ids[0],
                    exc,
                )
                return False
            if not primary_ok:
                return False
            remaining_ids = queue_ids[1:]

        async def _delete_remaining(qid: int) -> bool:
            return await _delete_one(qid, ignore_not_found=ignore_remaining_not_found)

        outcome = await run_bounded_batch(
            remaining_ids,
            _delete_remaining,
            concurrency=ARR_QUEUE_DELETE_CONCURRENCY,
            deadline=effective_request_deadline(),
        )
        if outcome.aborted and outcome.aborted_by is not None:
            raise outcome.aborted_by
        if outcome.has_errors:
            for entry in outcome.errors:
                if isinstance(entry.error, IntegrationError):
                    raise entry.error
            for entry in outcome.errors:
                log.warning(
                    "[%s] Failed to delete queue item %s: %s",
                    self.name,
                    entry.item,
                    entry.error,
                )
            return False
        if outcome.skipped_count > 0:
            log.warning(
                "[%s] Queue item delete stopped at deadline (%d deleted, %d skipped)",
                self.name,
                len(outcome.succeeded),
                outcome.skipped_count,
            )
            return False
        return all(outcome.values)

    async def delete_queue_items(
        self,
        queue_ids: Iterable[int],
        remove_from_client: bool = True,
        blocklist: bool = False,
        deleted_ids: list[int] | None = None,
        ignore_secondary_not_found: bool = False,
    ) -> bool:
        """Bulk-delete queue items via /api/v3/queue/bulk with bounded fallback.

        IDs that were actually removed are appended to ``deleted_ids`` (when
        given), even if a later single-item fallback delete fails or raises.
        """
        unique_ids = list(
            dict.fromkeys(int(qid) for qid in queue_ids if qid is not None)
        )
        if not unique_ids:
            return True

        # Preserve compatibility when tests monkeypatch `delete_queue_item` directly.
        if self._has_override("delete_queue_item", ArrClient.delete_queue_item):
            return await self._delete_queue_items_fallback(
                unique_ids,
                remove_from_client=remove_from_client,
                blocklist=blocklist,
                deleted_ids=deleted_ids,
                ignore_secondary_not_found=ignore_secondary_not_found,
            )

        params = {
            "removeFromClient": "true" if remove_from_client else "false",
            "blocklist": "true" if blocklist else "false",
        }
        try:
            await self.request(
                "DELETE",
                "/api/v3/queue/bulk",
                params=params,
                json={"ids": unique_ids},
            )
            if hasattr(self.get_queue, "cache_clear"):
                self.get_queue.cache_clear()
            if deleted_ids is not None:
                deleted_ids.extend(unique_ids)
            return True
        except IntegrationError as exc:
            if exc.status_code in {404, 405}:
                log.info(
                    "[%s] Bulk queue delete unsupported (HTTP %s); falling back to bounded single-item deletes for %d item(s)",
                    self.name,
                    exc.status_code,
                    len(unique_ids),
                )
                return await self._delete_queue_items_fallback(
                    unique_ids,
                    remove_from_client=remove_from_client,
                    blocklist=blocklist,
                    deleted_ids=deleted_ids,
                    ignore_secondary_not_found=ignore_secondary_not_found,
                )
            raise
        except Exception as exc:
            log.warning(
                "[%s] Failed to bulk-delete %d queue item(s): %s",
                self.name,
                len(unique_ids),
                exc,
            )
            return False

    async def _trigger_research(
        self,
        item_id: int | None,
        episode_ids: list[int] | None = None,
    ) -> dict | None:
        raise NotImplementedError

    async def blocklist_and_research(
        self,
        queue_id: int,
        *,
        queue_ids: Iterable[int] | None = None,
        item_id: int | None = None,
        episode_ids: list[int] | None = None,
        movie_id: int | None = None,
        series_id: int | None = None,
    ) -> dict[str, Any]:
        """Delete & blocklist bad/stuck queue item(s), then trigger a fresh search."""
        all_qids = list(
            dict.fromkeys(
                int(qid)
                for qid in [queue_id, *(queue_ids or ())]
                if qid is not None
            )
        )
        primary_qid = all_qids[0]
        target_id = item_id if item_id is not None else (movie_id if movie_id is not None else series_id)
        ep_ids = list(dict.fromkeys(int(eid) for eid in (episode_ids or []) if eid is not None))

        with scoped_request_deadline(ARR_BLOCKLIST_DEADLINE_SECONDS):
            if target_id is None and not ep_ids:
                qid_set = set(all_qids)
                try:
                    for record in await self.get_queue():
                        if record.get("id") not in qid_set:
                            continue
                        if self.media_type == "movie":
                            if target_id is None:
                                target_id = record.get("movieId") or (record.get("movie") or {}).get("id")
                        else:
                            if target_id is None:
                                target_id = record.get("seriesId") or (record.get("series") or {}).get("id")
                            ep = record.get("episode") or {}
                            ep_id = record.get("episodeId") or ep.get("id")
                            if ep_id is not None and int(ep_id) not in ep_ids:
                                ep_ids.append(int(ep_id))
                        if len(qid_set) == 1:
                            break
                except Exception as exc:  # noqa: BLE001 - delete still proceeds
                    log_integration_failure(
                        log,
                        "Queue lookup before blocklist failed",
                        exc,
                        service=self.name,
                    )
                    if isinstance(exc, TRANSIENT_SERVICE_ERRORS):
                        raise

            if len(all_qids) > 1:
                deleted = await self.delete_queue_items(
                    all_qids,
                    remove_from_client=True,
                    blocklist=True,
                    ignore_secondary_not_found=True,
                )
            else:
                deleted = await self.delete_queue_item(
                    primary_qid, remove_from_client=True, blocklist=True
                )
            if not deleted:
                return {
                    "ok": False,
                    "deleted": False,
                    "searched": False,
                    "queue_id": primary_qid,
                    "item_id": target_id,
                }

            cmd: dict | None = None
            if target_id is not None or ep_ids:
                try:
                    cmd = await self._trigger_research(target_id, ep_ids)
                except (IntegrationError, TimeoutError) as exc:
                    log_integration_failure(
                        log,
                        "Post-blocklist replacement search failed",
                        exc,
                        service=self.name,
                    )
                    cmd = None

        return {
            "ok": True,
            "deleted": True,
            "searched": cmd is not None,
            "queue_id": primary_qid,
            "item_id": target_id,
            "command": cmd,
        }

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_calendar(self, days: int = 14) -> list[dict]:
        """Fetch upcoming releases/episodes over the next `days` UTC days (cached 30s)."""
        if not self.configured:
            return []
        start = datetime.now(UTC)
        end = start + timedelta(days=max(1, int(days)))
        params: dict[str, Any] = {
            "start": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "end": end.strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        if self.media_type == "show":
            params["includeSeries"] = "true"
        payload = await self.get("/api/v3/calendar", params=params)
        return payload if isinstance(payload, list) else []

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_health(self) -> list[dict]:
        """Fetch upstream health warnings/errors from /api/v3/health."""
        if not self.configured:
            return []
        payload = await self.get("/api/v3/health")
        return payload if isinstance(payload, list) else []

    def _prepare_existing_item_update(self, item_payload: dict[str, Any], **_scope: Any) -> bool:
        """Apply media-specific mutations on a copied payload before PUT; return True if modified."""
        return False

    async def _search_existing_item(
        self, library_item: dict[str, Any], item_id: int, *, search_now: bool, update_errors: list[str], **_scope: Any
    ) -> dict[str, Any]:
        raise NotImplementedError

    def _build_add_payload_extras(
        self, candidate: dict[str, Any], *, monitored: bool, search_now: bool, **_scope: Any
    ) -> dict[str, Any]:
        raise NotImplementedError

    async def _finalize_added_item(
        self, item_id: int | None, title_str: str | None, *, search_now: bool, **_scope: Any
    ) -> dict[str, Any]:
        return {
            "cmd": {"name": self.search_command_name, "trigger": "addOptions"} if search_now else None,
            "action": "added_and_searched" if search_now else "added",
            "message": (
                f"Added '{title_str}' to the library and initiated search."
                if search_now
                else f"Added '{title_str}' to the library."
            ),
        }

    async def _add_or_search(
        self,
        *,
        term: str | None = None,
        external_id: int | None = None,
        year: int | None = None,
        quality_profile_id: int | None = None,
        root_folder_path: str | None = None,
        monitored: bool = True,
        search_now: bool = True,
        allow_add: bool = False,
        **scope: Any,
    ) -> dict[str, Any]:
        """Shared add-or-search workflow for Radarr and Sonarr."""
        if not self.configured:
            raise IntegrationError(self.name, "Media search service is not configured on this server.")

        with scoped_request_deadline(ARR_ADD_OR_SEARCH_DEADLINE_SECONDS):
            return await self._add_or_search_scoped(
                term=term,
                external_id=external_id,
                year=year,
                quality_profile_id=quality_profile_id,
                root_folder_path=root_folder_path,
                monitored=monitored,
                search_now=search_now,
                allow_add=allow_add,
                **scope,
            )

    async def _add_or_search_scoped(
        self,
        *,
        term: str | None = None,
        external_id: int | None = None,
        year: int | None = None,
        quality_profile_id: int | None = None,
        root_folder_path: str | None = None,
        monitored: bool = True,
        search_now: bool = True,
        allow_add: bool = False,
        **scope: Any,
    ) -> dict[str, Any]:
        library_item = None
        candidate = None

        if external_id:
            library_item = await self.get_by_external_id(external_id)
            if not library_item:
                candidates = await self.lookup(f"{self.lookup_prefix}:{external_id}") or await self.lookup(term or str(external_id))
                if candidates:
                    candidate = candidates[0]
        elif term:
            # Extract year from term e.g. "Dune (1984)" if year not explicitly passed
            if not year:
                match = re.search(r"[\(\[]\s*((?:19|20)\d{2})\s*[\)\]]", term)
                if match:
                    year = int(match.group(1))

            candidates = await self.lookup(term)
            if not candidates and year:
                clean_term = re.sub(r"[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]", "", term).strip()
                if clean_term and clean_term != term:
                    candidates = await self.lookup(clean_term)

            if candidates:
                candidate = candidates[0]
                if year:
                    exact = [c for c in candidates if c.get("year") == year]
                    if exact:
                        candidate = exact[0]
                    else:
                        close = [c for c in candidates if c.get("year") and abs(c["year"] - year) <= 1]
                        if close:
                            candidate = close[0]

                if candidate.get("id"):
                    library_item = candidate
                else:
                    cand_ext_id = candidate.get(self.id_field)
                    if cand_ext_id:
                        external_id = cand_ext_id
                        library_item = await self.get_by_external_id(cand_ext_id)

        if library_item:
            item_id = library_item["id"]
            working_item: dict[str, Any] = dict(library_item)
            was_monitored = bool(working_item.get("monitored"))
            needs_update = False
            if monitored and not was_monitored:
                working_item["monitored"] = True
                needs_update = True
            try:
                if await self.ensure_searchable_tag(working_item, media_type=self.media_type, update_remote=False):
                    needs_update = True
            except TRANSIENT_SERVICE_ERRORS as exc:
                log_integration_failure(
                    log,
                    f"Searchable tag check failed for {self.entity_label.lower()} {item_id}",
                    exc,
                    service=self.name,
                )
                raise
            except Exception as exc:  # noqa: BLE001 - best-effort category tag
                log.debug("[%s] Searchable tag check skipped for %s: %s", self.name, item_id, exc)

            if self._prepare_existing_item_update(working_item, **scope):
                needs_update = True

            effective_item = library_item
            update_errors: list[str] = []
            if needs_update:
                try:
                    await self.put(f"{self.entity_path}/{item_id}", json=working_item)
                    self._clear_library_caches()
                    effective_item = working_item
                except Exception as exc:
                    log_integration_failure(
                        log,
                        f"Failed to update {self.entity_label.lower()} {item_id}",
                        exc,
                        service=self.name,
                    )
                    if isinstance(exc, TRANSIENT_SERVICE_ERRORS):
                        raise
                    update_errors.append(str(exc))

            search_info = await self._search_existing_item(
                effective_item, item_id, search_now=search_now, update_errors=update_errors, **scope
            )
            if search_now and hasattr(self.get_queue, "cache_clear"):
                self.get_queue.cache_clear()

            combined_error = "; ".join(update_errors) if update_errors else None
            warning_msg = f"Failed to update monitored state: {combined_error}" if combined_error else None
            base_msg = search_info["message"]
            result: dict[str, Any] = {
                "ok": True,
                "status": "searched_existing",
                "reason_code": "search_dispatched" if search_now else "already_in_library",
                "action": search_info["action"],
                "already_existed": True,
                self.item_id_key: item_id,
                "title": library_item.get("title"),
                "year": library_item.get("year"),
                self.external_id_key: external_id or library_item.get(self.id_field),
                **search_info.get("extra_fields", {}),
                "has_file": search_info["has_file"],
                "monitored": search_info["monitored"],
                "search_initiated": search_now,
                "command": search_info["cmd"],
                "message": f"{base_msg} Warning: {warning_msg}" if warning_msg else base_msg,
            }
            if warning_msg:
                result["warning"] = warning_msg
                result["warning_code"] = "monitored_state_update_failed"
                result["diagnostic"] = combined_error
            return result

        if not candidate:
            msg = f"{self.entity_label} not found on lookup for {term or external_id}"
            raise IntegrationError(self.name, msg, public_message=msg)

        if not allow_add:
            return {
                "ok": False,
                "not_in_library": True,
                "reason_code": "watchlist_only",
                "already_existed": False,
                "search_initiated": False,
                "title": (candidate or {}).get("title") or term,
                "year": (candidate or {}).get("year") or year,
                "message": "Item is not in the server library yet. Requests must be added via your Plex Watchlist.",
            }

        if not quality_profile_id:
            profiles = await self.get_quality_profiles()
            if not profiles:
                raise IntegrationError(self.name, "No quality profile configured.")
            quality_profile_id = profiles[0]["id"]

        if not root_folder_path:
            root_folders = await self.get_root_folders()
            if not root_folders:
                raise IntegrationError(self.name, "No root folder configured.")
            root_folder_path = root_folders[0]["path"]

        tag_ids = await self._category_tags_for_candidate(candidate, media_type=self.media_type)
        payload: dict[str, Any] = {
            "title": candidate.get("title"),
            "qualityProfileId": quality_profile_id,
            "titleSlug": candidate.get("titleSlug"),
            "images": candidate.get("images") or [],
            self.id_field: candidate.get(self.id_field),
            "year": candidate.get("year"),
            "rootFolderPath": root_folder_path,
            "monitored": monitored,
            "tags": tag_ids,
            **self._build_add_payload_extras(candidate, monitored=monitored, search_now=search_now, **scope),
        }

        new_item = await self.post(self.entity_path, json=payload)
        self._clear_library_caches()
        item_id = new_item.get("id") if isinstance(new_item, dict) else None
        title_str = (new_item.get("title") if isinstance(new_item, dict) else None) or candidate.get("title")
        year_val = (new_item.get("year") if isinstance(new_item, dict) else None) or candidate.get("year")
        added_info = await self._finalize_added_item(item_id, title_str, search_now=search_now, **scope)
        return {
            "ok": True,
            "status": "added_and_searched" if search_now else "added",
            "reason_code": "added_and_searched" if search_now else "added_to_library",
            "action": added_info["action"],
            "already_existed": False,
            self.item_id_key: item_id,
            "title": title_str,
            "year": year_val,
            self.external_id_key: candidate.get(self.id_field),
            **added_info.get("extra_fields", {}),
            "has_file": False,
            "monitored": bool(monitored),
            "search_initiated": search_now,
            "command": added_info["cmd"],
            "message": added_info["message"],
        }

    async def _resolve_describe_base(
        self, term: str
    ) -> tuple[dict[str, Any], dict[str, Any] | None, list[dict[str, Any]] | BaseException] | None:
        """Look up a title, concurrently fetch its library entry and queue, and build the base summary."""
        candidates = await self.lookup(term)
        if not candidates:
            return None

        best = candidates[0]
        external_id = best.get(self.id_field)
        library: dict[str, Any] | None = None
        queue_res: list[dict[str, Any]] | BaseException = []
        if external_id:
            library_res, queue_res = await asyncio.gather(
                self.get_by_external_id(external_id),
                self.get_queue(),
                return_exceptions=True,
            )
            if isinstance(library_res, BaseException):
                raise library_res
            if isinstance(queue_res, BaseException) and not isinstance(queue_res, Exception):
                raise queue_res
            library = library_res

        result: dict[str, Any] = {
            "media_type": self.media_type,
            "title": best.get("title"),
            "year": best.get("year"),
            "overview": best.get("overview"),
            self.external_id_key: external_id,
            "poster": arr_poster(library) or arr_poster(best),
            "in_library": library is not None,
            "available": False,
            "tags": library.get("tags") or best.get("tags") or [] if library else (best.get("tags") or []),
            "alternatives": [
                {
                    "title": c.get("title"),
                    "year": c.get("year"),
                    self.external_id_key: c.get(self.id_field),
                }
                for c in candidates[1:4]
            ],
        }
        return result, library, queue_res

    def _format_queue_entry(self, record: dict[str, Any], **extra: Any) -> dict[str, Any]:
        """Serialize shared queue status, progress, and health fields for a queue record."""
        entry: dict[str, Any] = {
            **extra,
            "status": queue_status(record),
            "progress_percent": _progress(record),
            "time_left": record.get("timeleft"),
            "error": record.get("errorMessage"),
            **_queue_health_fields(record, self.media_type),
        }
        download_id = str(record.get("downloadId") or "").strip().lower()
        if download_id:
            entry["_download_id"] = download_id
        return entry


class RadarrClient(ArrClient):
    name = "radarr"
    id_field = "tmdbId"
    lookup_prefix = "tmdb"
    entity_path = "/api/v3/movie"
    entity_label = "Movie"
    media_type = "movie"
    item_id_key = "movie_id"
    external_id_key = "tmdb_id"

    def __init__(self) -> None:
        super().__init__(settings.radarr_url)
        self.api_key = settings.radarr_api_key

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_movie(self, movie_id: int) -> dict | None:
        """Fetch movie details by Radarr internal ID."""
        return await self.get(f"/api/v3/movie/{movie_id}")

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_library_movies(self) -> list[dict]:
        """Fetch all movies in the Radarr library."""
        payload = await self.get(self.entity_path)
        return payload if isinstance(payload, list) else []

    async def get_library_items(self) -> list[dict]:
        return await self.get_library_movies()

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_queue(self) -> list[dict]:
        payload = await self.get(
            "/api/v3/queue",
            params={"includeMovie": "true", "pageSize": 200},
        )
        return (payload or {}).get("records", [])

    async def search_movies(self, movie_ids: list[int]) -> dict:
        """Trigger POST /api/v3/command with MoviesSearch and movieIds."""
        return await self.post(
            "/api/v3/command",
            json={"name": "MoviesSearch", "movieIds": movie_ids},
        )

    async def _trigger_research(
        self,
        item_id: int | None,
        episode_ids: list[int] | None = None,
    ) -> dict | None:
        if item_id is None:
            return None
        return await self.search_movies([int(item_id)])

    async def _search_existing_item(
        self, library_item: dict[str, Any], item_id: int, *, search_now: bool, update_errors: list[str], **_scope: Any
    ) -> dict[str, Any]:
        cmd = await self.search_movies([item_id]) if search_now else None
        title = library_item.get("title")
        return {
            "cmd": cmd,
            "action": "searched_existing",
            "message": (
                f"Movie '{title}' is already in the library. Initiated search."
                if search_now
                else f"Movie '{title}' is already in the library."
            ),
            "has_file": bool(library_item.get("hasFile")),
            "monitored": bool(library_item.get("monitored")),
        }

    def _build_add_payload_extras(
        self, candidate: dict[str, Any], *, monitored: bool, search_now: bool, **_scope: Any
    ) -> dict[str, Any]:
        return {"addOptions": {"searchForMovie": search_now}}

    async def add_or_search_movie(
        self,
        term: str | None = None,
        tmdb_id: int | None = None,
        year: int | None = None,
        quality_profile_id: int | None = None,
        root_folder_path: str | None = None,
        monitored: bool = True,
        search_now: bool = True,
        allow_add: bool = False,
    ) -> dict[str, Any]:
        """Trigger auto search for an existing movie, or add only when allow_add=True."""
        return await self._add_or_search(
            term=term,
            external_id=tmdb_id,
            year=year,
            quality_profile_id=quality_profile_id,
            root_folder_path=root_folder_path,
            monitored=monitored,
            search_now=search_now,
            allow_add=allow_add,
        )

    async def describe(self, term: str) -> dict | None:
        """Resolve a title to its library + download state.

        Returns a flat, agent-friendly summary rather than raw Radarr JSON.
        """
        resolved = await self._resolve_describe_base(term)
        if resolved is None:
            return None
        result, library, queue_res = resolved

        if library:
            movie_file = library.get("movieFile") or {}
            quality = (movie_file.get("quality") or {}).get("quality") or {}
            result.update(
                {
                    "available": bool(library.get("hasFile")),
                    "monitored": library.get("monitored"),
                    "resolution": quality.get("name"),
                    "size_gb": round((library.get("sizeOnDisk") or 0) / 1_073_741_824, 2),
                    "radarr_id": library.get("id"),
                    "tags": library.get("tags") or [],
                }
            )

            if isinstance(queue_res, BaseException):
                if not library.get("hasFile"):
                    raise queue_res
            else:
                matches = [
                    record
                    for record in queue_res
                    if record.get("movieId") == library.get("id")
                ]
                if matches:
                    record = select_worst_arr_record(matches)
                    result["download"] = self._format_queue_entry(
                        record,
                        estimated_completion=record.get("estimatedCompletionTime"),
                    )

        return result


class SonarrClient(ArrClient):
    name = "sonarr"
    id_field = "tvdbId"
    lookup_prefix = "tvdb"
    entity_path = "/api/v3/series"
    entity_label = "Series"
    media_type = "show"
    item_id_key = "series_id"
    external_id_key = "tvdb_id"
    search_command_name = "SeriesSearch"

    def __init__(self) -> None:
        super().__init__(settings.sonarr_url)
        self.api_key = settings.sonarr_api_key

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_series(self, series_id: int) -> dict | None:
        """Fetch series details by Sonarr internal ID."""
        return await self.get(f"/api/v3/series/{series_id}")

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_library_series(self) -> list[dict]:
        """Fetch all series in the Sonarr library."""
        payload = await self.get(self.entity_path)
        return payload if isinstance(payload, list) else []

    async def get_library_items(self) -> list[dict]:
        return await self.get_library_series()

    def _should_ensure_searchable_tag(self, item: dict[str, Any]) -> bool:
        episode_files = ((item.get("statistics") or {}).get("episodeFileCount") or 0)
        return bool(item.get("monitored") or episode_files == 0)

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_queue(self) -> list[dict]:
        payload = await self.get(
            "/api/v3/queue",
            params={
                "includeSeries": "true",
                "includeEpisode": "true",
                "pageSize": 200,
            },
        )
        return (payload or {}).get("records", [])

    async def search_series(self, series_id: int) -> dict:
        """Trigger POST /api/v3/command with SeriesSearch."""
        return await self.post(
            "/api/v3/command",
            json={"name": "SeriesSearch", "seriesId": series_id},
        )

    async def search_season(self, series_id: int, season_number: int) -> dict:
        """Trigger POST /api/v3/command with SeasonSearch."""
        return await self.post(
            "/api/v3/command",
            json={"name": "SeasonSearch", "seriesId": series_id, "seasonNumber": season_number},
        )

    async def search_episodes(self, episode_ids: list[int]) -> dict:
        """Trigger POST /api/v3/command with EpisodeSearch."""
        return await self.post(
            "/api/v3/command",
            json={"name": "EpisodeSearch", "episodeIds": episode_ids},
        )

    async def _trigger_research(
        self,
        item_id: int | None,
        episode_ids: list[int] | None = None,
    ) -> dict | None:
        if episode_ids:
            return await self.search_episodes([int(eid) for eid in episode_ids])
        if item_id is not None:
            return await self.search_series(int(item_id))
        return None

    async def get_episodes(self, series_id: int, season_number: int | None = None) -> list[dict]:
        """Fetch episodes for a series and optionally season."""
        params: dict[str, Any] = {"seriesId": series_id}
        if season_number is not None:
            params["seasonNumber"] = season_number
        res = await self.get("/api/v3/episode", params=params)
        return res if isinstance(res, list) else []

    def _prepare_existing_item_update(
        self, item_payload: dict[str, Any], *, season: int | None = None, **_scope: Any
    ) -> bool:
        if season is None:
            return False
        seasons = item_payload.get("seasons") or []
        if not any(s.get("seasonNumber") == season and not s.get("monitored") for s in seasons):
            return False
        item_payload["seasons"] = [
            {**s, "monitored": True}
            if s.get("seasonNumber") == season and not s.get("monitored")
            else s
            for s in seasons
        ]
        return True

    async def _search_existing_item(
        self,
        library_item: dict[str, Any],
        item_id: int,
        *,
        search_now: bool,
        update_errors: list[str],
        season: int | None = None,
        episode: int | None = None,
        **_scope: Any,
    ) -> dict[str, Any]:
        cmd = None
        action = "searched_existing"
        msg = f"Series '{library_item.get('title')}' is already in the library."
        target_ep: dict[str, Any] | None = None
        episode_monitor_ok = True
        if search_now:
            if episode is not None:
                episodes = await self.get_episodes(item_id, season_number=season)
                target_ep = next((e for e in episodes if e.get("episodeNumber") == episode), None)
                if target_ep:
                    ep_season = target_ep.get("seasonNumber", season or 1)
                    if not target_ep.get("monitored"):
                        ep_payload = {**target_ep, "monitored": True}
                        try:
                            await self.put(f"/api/v3/episode/{target_ep['id']}", json=ep_payload)
                        except Exception as exc:
                            log_integration_failure(
                                log,
                                f"Failed to update episode {target_ep.get('id')}",
                                exc,
                                service=self.name,
                            )
                            if isinstance(exc, TRANSIENT_SERVICE_ERRORS):
                                raise
                            episode_monitor_ok = False
                            update_errors.append(str(exc))
                    cmd = await self.search_episodes([target_ep["id"]])
                    action = "searched_existing_episode"
                    msg = f"Initiated search for S{ep_season:02d}E{episode:02d} of '{library_item.get('title')}'."
                elif season is not None:
                    cmd = await self.search_season(item_id, season)
                    action = "searched_existing_season"
                    msg = f"Episode {episode} not found; initiated season {season} search for '{library_item.get('title')}'."
                else:
                    cmd = await self.search_series(item_id)
                    action = "searched_existing_series"
                    msg = f"Episode {episode} not found; initiated series search for '{library_item.get('title')}'."
            elif season is not None:
                cmd = await self.search_season(item_id, season)
                action = "searched_existing_season"
                msg = f"Initiated search for season {season} of '{library_item.get('title')}'."
            else:
                cmd = await self.search_series(item_id)
                action = "searched_existing_series"
                msg = f"Initiated search for series '{library_item.get('title')}'."

        matched_season = (
            next((s for s in (library_item.get("seasons") or []) if s.get("seasonNumber") == season), None)
            if season is not None
            else None
        )
        season_monitored = bool(matched_season.get("monitored")) if matched_season is not None else True
        actual_monitored = bool(library_item.get("monitored")) and season_monitored and episode_monitor_ok

        stats = library_item.get("statistics") or {}
        has_file = bool(int(stats.get("episodeFileCount") or 0) > 0)
        if episode is not None:
            is_complete = bool(target_ep and target_ep.get("hasFile"))
        else:
            scope_stats = ((matched_season or {}).get("statistics") or {}) if season is not None else stats
            s_files = int(scope_stats.get("episodeFileCount") or 0)
            s_total = int(scope_stats.get("episodeCount") or scope_stats.get("totalEpisodeCount") or 0)
            is_complete = s_total > 0 and s_files >= s_total

        return {
            "cmd": cmd,
            "action": action,
            "message": msg,
            "has_file": has_file,
            "monitored": actual_monitored,
            "extra_fields": {"season": season, "episode": episode, "is_complete": is_complete},
        }

    def _build_add_payload_extras(
        self, candidate: dict[str, Any], *, monitored: bool, search_now: bool, season: int | None = None, episode: int | None = None, **_scope: Any
    ) -> dict[str, Any]:
        candidate_seasons = [
            {
                **s,
                "monitored": (s.get("seasonNumber") == season) if season is not None else monitored,
            }
            for s in (candidate.get("seasons") or [])
        ]
        return {
            "seasons": candidate_seasons,
            "addOptions": {"searchForMissingEpisodes": search_now if (season is None and episode is None) else False},
        }

    async def _finalize_added_item(
        self, item_id: int | None, title_str: str | None, *, search_now: bool, season: int | None = None, episode: int | None = None, **_scope: Any
    ) -> dict[str, Any]:
        cmd = None
        action = "added_and_searched" if search_now else "added"
        msg = f"Added '{title_str}' to the library and initiated search." if search_now else f"Added '{title_str}' to the library."
        if search_now and item_id:
            if episode is not None:
                episodes = await self.get_episodes(item_id, season_number=season)
                target_ep = next((e for e in episodes if e.get("episodeNumber") == episode), None)
                if target_ep:
                    ep_season = target_ep.get("seasonNumber", season or 1)
                    cmd = await self.search_episodes([target_ep["id"]])
                    action = "added_and_searched_episode"
                    msg = f"Added '{title_str}' (S{ep_season:02d}E{episode:02d}) to the library and initiated search."
                elif season is not None:
                    cmd = await self.search_season(item_id, season)
                    action = "added_and_searched_season"
                    msg = f"Added '{title_str}' (Season {season}) to the library and initiated search."
                else:
                    cmd = {"name": "SeriesSearch", "trigger": "addOptions"}
            elif season is not None:
                cmd = await self.search_season(item_id, season)
                action = "added_and_searched_season"
                msg = f"Added '{title_str}' (Season {season}) to the library and initiated search."
            else:
                cmd = {"name": "SeriesSearch", "trigger": "addOptions"}

        return {
            "cmd": cmd,
            "action": action,
            "message": msg,
            "extra_fields": {"season": season, "episode": episode, "is_complete": False},
        }

    async def add_or_search_series(
        self,
        term: str | None = None,
        tvdb_id: int | None = None,
        year: int | None = None,
        season: int | None = None,
        episode: int | None = None,
        quality_profile_id: int | None = None,
        root_folder_path: str | None = None,
        monitored: bool = True,
        search_now: bool = True,
        allow_add: bool = False,
    ) -> dict[str, Any]:
        """Trigger auto search for an existing series, or add only when allow_add=True."""
        return await self._add_or_search(
            term=term,
            external_id=tvdb_id,
            year=year,
            quality_profile_id=quality_profile_id,
            root_folder_path=root_folder_path,
            monitored=monitored,
            search_now=search_now,
            allow_add=allow_add,
            season=season,
            episode=episode,
        )

    async def describe(self, term: str, season: int | None = None) -> dict | None:
        resolved = await self._resolve_describe_base(term)
        if resolved is None:
            return None
        result, library, queue_res = resolved

        if library:
            stats = library.get("statistics") or {}
            result.update(
                {
                    "monitored": library.get("monitored"),
                    "sonarr_id": library.get("id"),
                    "episode_count": stats.get("episodeCount"),
                    "episode_file_count": stats.get("episodeFileCount"),
                    "percent_complete": stats.get("percentOfEpisodes"),
                    "size_gb": round((stats.get("sizeOnDisk") or 0) / 1_073_741_824, 2),
                    "tags": library.get("tags") or [],
                }
            )
            result["available"] = bool(stats.get("episodeFileCount"))

            parent_monitored = bool(library.get("monitored"))
            seasons = []
            for entry in library.get("seasons") or []:
                season_stats = entry.get("statistics") or {}
                season_monitored = parent_monitored and bool(entry.get("monitored"))
                seasons.append(
                    {
                        "season": entry.get("seasonNumber"),
                        "monitored": season_monitored,
                        "season_monitored": bool(entry.get("monitored")),
                        "parent_monitored": parent_monitored,
                        "episode_file_count": season_stats.get("episodeFileCount"),
                        "episode_count": season_stats.get("totalEpisodeCount"),
                        "percent_complete": season_stats.get("percentOfEpisodes"),
                    }
                )
            if season is not None:
                matched_seasons = [s for s in seasons if s["season"] == season]
                result["seasons"] = matched_seasons
                if matched_seasons:
                    result["monitored"] = bool(matched_seasons[0]["monitored"])
                else:
                    result["monitored"] = False
            else:
                result["seasons"] = seasons

            if isinstance(queue_res, BaseException):
                raise queue_res
            matching_records: list[dict[str, Any]] = []
            for record in queue_res:
                if record.get("seriesId") != library.get("id"):
                    continue
                episode = record.get("episode") or {}
                if season is not None and episode.get("seasonNumber") != season:
                    continue
                matching_records.append(record)

            matching_records.sort(
                key=lambda r: reason_severity((diagnose_arr_record(r) or (None, None))[0])
            )

            downloads = []
            for record in matching_records[:10]:
                episode = record.get("episode") or {}
                downloads.append(
                    self._format_queue_entry(
                        record,
                        season=episode.get("seasonNumber"),
                        episode=episode.get("episodeNumber"),
                    )
                )
            if downloads:
                result["downloads"] = downloads

        return result


radarr = RadarrClient()
sonarr = SonarrClient()
