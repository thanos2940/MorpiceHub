"""Pulsarr — read-only.

Pulsarr owns the request lifecycle: it watches Plex watchlists, applies routing
rules, enforces quotas and raises approvals. The hub never writes to it. We add
items to the user's Plex watchlist (see plex_discover.py) and Pulsarr takes it
from there; here we only *read* the resulting state so the agent can report
progress and remaining quota.

Path derivation: routes live at `src/routes/v1/<group>/<file>.ts` and
`@fastify/autoload` defaults `dirNameRoutePrefix` to true, so a route declared
as `/requests` inside `approval/` is served at `/v1/approval/requests`.
Verify against your instance's live spec at `<pulsarr>/api/docs`.
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

from app.config import settings
from app.integrations.base import (
    TTL_LIVE,
    TTL_METADATA,
    TTL_QUERY,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
    log_integration_failure,
    sanitize_error_message,
)
from app.resilience import run_bounded_batch

if TYPE_CHECKING:
    import httpx
    from sqlmodel import Session

    from app.models import User

log = logging.getLogger(__name__)

# Terminal-ish states we surface differently from "still pending".
_RESOLVED_STATES = {"approved", "auto_approved", "rejected", "expired"}
_PENDING_WATCHLIST_STATUSES = {"pending_approval", "pending", "held", "quota_exceeded"}
_TMDB_THUMB_BASE = "https://image.tmdb.org/t/p/w342"
_BULK_FALLBACK_CONCURRENCY = 4
_BULK_FALLBACK_STATUS_CODES = {404, 405, 501}

# Total monotonic deadline budget for bulk quota fallback fan-out so worst-case
# latency stays strictly below the frontend's 15s DEFAULT_TIMEOUT_MS window.
PULSARR_BULK_FALLBACK_DEADLINE_SECONDS = 12.0

_pulsarr_deadline_var: contextvars.ContextVar[float | None] = contextvars.ContextVar(
    "_pulsarr_deadline_var", default=None
)


@contextmanager
def _scoped_pulsarr_deadline(seconds: float | None = None) -> Iterator[float]:
    """Scope a shared monotonic deadline in `_pulsarr_deadline_var`, inheriting any outer deadline."""
    existing = _pulsarr_deadline_var.get()
    if existing is not None:
        yield existing
        return
    budget = PULSARR_BULK_FALLBACK_DEADLINE_SECONDS if seconds is None else seconds
    deadline = time.monotonic() + budget
    token = _pulsarr_deadline_var.set(deadline)
    try:
        yield deadline
    finally:
        _pulsarr_deadline_var.reset(token)


class _EmptyBulkQuotaResult(Exception):
    """Internal sentinel preventing async_ttl_cache from caching empty fallback results."""


class _BulkQuotaDeadlineExceeded(IntegrationError):
    """Internal IntegrationError subclass used to abort bulk quota fallback on deadline expiry."""


_WATCHLIST_STATUS_ALIASES = {
    "watchlist": "watchlisted",
    "synced": "watchlisted",
    "completed": "available",
}


def normalize_watchlist_status(raw_status: Any) -> str:
    """Normalize raw Pulsarr/Plex watchlist status tokens to canonical values."""
    token = str(raw_status or "").strip().lower()
    if not token:
        return "watchlisted"
    return _WATCHLIST_STATUS_ALIASES.get(token, token)


def _normalize_media_type(raw_type: Any) -> str:
    mt = str(raw_type or "movie").strip().lower()
    if mt in {"show", "series", "tv"}:
        return "show"
    return "movie"


def _normalize_thumb(thumb: Any) -> str | None:
    if not thumb:
        return None
    text = str(thumb).strip()
    if not text:
        return None
    if text.startswith("/") and not text.startswith("//") and not text.lower().startswith("http"):
        return f"{_TMDB_THUMB_BASE}{text}"
    return text


def _build_quota_meter(quota: dict[str, Any] | None, held_count: int) -> dict[str, Any] | None:
    if quota is None and held_count == 0:
        return None
    q = quota or {}
    return {
        "quota_type": q.get("quotaType"),
        "limit": q.get("quotaLimit"),
        "used": int(q.get("currentUsage") or 0),
        "exceeded": bool(q.get("exceeded")),
        "reset_date": q.get("resetDate"),
        "watchlist_cap": q.get("watchlistCap"),
        "watchlist_usage": q.get("watchlistUsage"),
        "watchlist_cap_exceeded": bool(q.get("watchlistCapExceeded")),
        "pending_held": held_count,
    }


def is_limited_for(summary: dict[str, Any] | None, media_type: str | None) -> bool:
    """Whether a Pulsarr limit summary indicates the user is currently capped."""
    if not summary:
        return False
    mt = (media_type or "").strip().lower()
    if mt == "movie":
        return bool(summary.get("movie_exceeded"))
    if mt in {"show", "series"}:
        return bool(summary.get("show_exceeded"))
    return bool(summary.get("any_exceeded"))


class PulsarrClient(ServiceClient):
    name = "pulsarr"

    def __init__(self) -> None:
        super().__init__(settings.pulsarr_url)
        self.api_key = settings.pulsarr_api_key

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        return headers

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json_body: Any = None,
        json: Any = None,
        headers: dict[str, str] | None = None,
        base_url: str | None = None,
        timeout: float | httpx.Timeout | None = None,
        deadline: float | None = None,
        max_attempts: int | None = None,
    ) -> Any:
        effective_deadline = _pulsarr_deadline_var.get() if deadline is None else deadline
        return await super().request(
            method,
            path,
            params=params,
            json_body=json_body,
            json=json,
            headers=headers,
            base_url=base_url,
            timeout=timeout,
            deadline=effective_deadline,
            max_attempts=max_attempts,
        )

    async def healthcheck(self) -> Any:
        return await self.get("/v1/watchlist-workflow/status")

    async def fetch_openapi(self) -> dict:
        """Pull the live OpenAPI spec.

        Exposed through the admin panel so the owner can confirm the paths
        below match their Pulsarr version rather than trusting this comment.
        """
        for path in ("/api/docs/json", "/api/docs/openapi.json", "/openapi.json"):
            try:
                spec = await self.get(path)
                if isinstance(spec, dict) and spec.get("paths"):
                    return spec
            except IntegrationError as exc:
                if exc.status_code == 404:
                    continue
                raise
        raise IntegrationError(self.name, "could not locate the OpenAPI spec")

    @async_ttl_cache(ttl=TTL_METADATA)
    async def list_users(self) -> list[dict]:
        payload = await self.get("/v1/users/list")
        if isinstance(payload, list):
            return payload
        return (payload or {}).get("users", [])

    async def find_user(
        self,
        plex_username: str,
        plex_uuid: str | None = None,
    ) -> dict | None:
        """Map a Plex UUID or username onto Pulsarr's own user record."""
        users = await self.list_users()
        target_uuid = (plex_uuid or "").strip().lower()
        if target_uuid:
            for user in users:
                rec_uuid = str(user.get("plex_uuid") or user.get("plexUuid") or "").strip().lower()
                if rec_uuid and rec_uuid == target_uuid:
                    return user

        target_name = (plex_username or "").strip().lower()
        if target_name:
            for user in users:
                name = str(user.get("name") or "").strip().lower()
                username = str(user.get("username") or "").strip().lower()
                if target_name in {name, username}:
                    return user
        return None

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_quota_status(
        self,
        pulsarr_user_id: str,
        content_type: str | None = None,
    ) -> dict | None:
        """Remaining request allowance for one user, or None if unlimited."""
        params = {"contentType": content_type} if content_type in {"movie", "show"} else None
        try:
            payload = await self.get(
                f"/v1/quota/users/{pulsarr_user_id}/status",
                params=params,
            )
        except IntegrationError as exc:
            # No quota configured is a 404 here, which is not an error state.
            if exc.status_code == 404:
                return None
            raise
        if isinstance(payload, dict) and "quotaStatus" in payload:
            return payload.get("quotaStatus")
        return payload

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_pending_held_count(self, pulsarr_user_id: str) -> dict[str, int]:
        """Count of watchlisted items currently held by quota or approval rules."""
        try:
            payload = await self.get(f"/v1/quota/users/{pulsarr_user_id}/pending-held-count")
        except IntegrationError as exc:
            if exc.status_code == 404:
                return {"movie": 0, "show": 0}
            raise
        return {
            "movie": int((payload or {}).get("movieCount") or 0),
            "show": int((payload or {}).get("showCount") or 0),
        }

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_user_watchlist(self, pulsarr_user_id: str) -> list[dict]:
        try:
            payload = await self.get(f"/v1/users/{pulsarr_user_id}/watchlist")
        except IntegrationError as exc:
            if exc.status_code == 404:
                return []
            raise
        data = (payload or {}).get("data") if isinstance(payload, dict) else {}
        data = data or {}
        items = data.get("items") or data.get("watchlistItems") or []
        return list(items) if isinstance(items, list) else []

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_approval_requests(self, status: str | None = None) -> list[dict]:
        params = {"status": status} if status else None
        payload = await self.get("/v1/approval/requests", params=params)
        if isinstance(payload, list):
            return payload
        return (payload or {}).get("requests") or (payload or {}).get("data") or []

    def _clear_approval_caches(self) -> None:
        for attr in (
            "get_approval_requests",
            "get_approval_stats",
            "get_user_watchlist",
            "get_quota_status",
            "get_pending_held_count",
            "_get_bulk_quota_status_cached",
        ):
            fn = getattr(self, attr, None)
            if fn is not None and hasattr(fn, "cache_clear"):
                fn.cache_clear()

    async def get_all_pending_approvals(self) -> list[dict[str, Any]]:
        """Return all pending Pulsarr approval requests with resolved usernames."""
        if not self.configured:
            return []
        requests_res, users_res = await asyncio.gather(
            self.get_approval_requests(status="pending"),
            self.list_users(),
            return_exceptions=True,
        )
        if isinstance(requests_res, Exception):
            raise requests_res

        users_raw = [] if isinstance(users_res, Exception) else (users_res or [])
        if isinstance(users_res, Exception):
            log_integration_failure(
                log,
                "Pulsarr list_users failed while resolving approvals",
                users_res,
                service=self.name,
            )

        user_map = {
            str(u.get("id")): (u.get("name") or u.get("username") or str(u.get("id")))
            for u in users_raw
            if isinstance(u, dict) and u.get("id") is not None
        }

        pending: list[dict[str, Any]] = []
        for r in requests_res or []:
            if not isinstance(r, dict):
                continue
            status_val = str(r.get("status") or "pending").strip().lower()
            if status_val in _RESOLVED_STATES:
                continue
            uid = str(r.get("userId") or r.get("user_id") or "")
            rk = r.get("ratingKey") or r.get("key") or r.get("rating_key")
            pending.append(
                {
                    "id": str(r.get("id") or ""),
                    "user_id": uid,
                    "username": user_map.get(uid) or r.get("username") or r.get("userName") or uid,
                    "title": r.get("contentTitle") or r.get("mediaTitle") or r.get("title") or "Unknown",
                    "media_type": _normalize_media_type(
                        r.get("contentType")
                        or r.get("mediaType")
                        or r.get("media_type")
                        or r.get("type")
                    ),
                    "rating_key": str(rk).strip() if rk is not None else None,
                    "status": status_val or "pending",
                    "reason": r.get("approvalReason") or r.get("reason"),
                    "notes": r.get("approvalNotes") or r.get("notes"),
                    "thumb": _normalize_thumb(r.get("thumb") or r.get("poster")),
                    "created_at": r.get("createdAt") or r.get("created_at"),
                    "expires_at": r.get("expiresAt") or r.get("expires_at"),
                }
            )
        return pending

    @async_ttl_cache(ttl=TTL_LIVE)
    async def get_approval_stats(self) -> dict[str, Any]:
        """Fetch summary approval statistics from Pulsarr."""
        if not self.configured:
            return {}
        payload = await self.get("/v1/approval/stats")
        return payload if isinstance(payload, dict) else {}

    async def approve_request(
        self,
        request_id: str | int,
        notes: str | None = None,
    ) -> dict[str, Any]:
        """Approve a held Pulsarr request (owner/admin only)."""
        body = {"approvalNotes": notes} if notes else {}
        payload = await self.post(f"/v1/approval/requests/{request_id}/approve", json=body)
        self._clear_approval_caches()
        return payload if isinstance(payload, dict) else {"ok": True}

    async def reject_request(
        self,
        request_id: str | int,
        notes: str | None = None,
    ) -> dict[str, Any]:
        """Reject a held Pulsarr request (owner/admin only)."""
        body = {"approvalNotes": notes} if notes else {}
        payload = await self.post(f"/v1/approval/requests/{request_id}/reject", json=body)
        self._clear_approval_caches()
        return payload if isinstance(payload, dict) else {"ok": True}

    async def get_bulk_quota_status(self, user_ids: list[str | int]) -> dict[str, dict[str, Any]]:
        """Fetch quota status for multiple Pulsarr users via bulk endpoint with per-user fallback."""
        if not self.configured or not user_ids:
            return {}
        clean_ids = tuple(
            sorted(
                {
                    str(uid).strip()
                    for uid in user_ids
                    if uid is not None and str(uid).strip()
                }
            )
        )
        if not clean_ids:
            return {}
        try:
            cached = await self._get_bulk_quota_status_cached(clean_ids)
        except _EmptyBulkQuotaResult:
            return {}
        return dict(cached)

    @async_ttl_cache(ttl=TTL_QUERY)
    async def _get_bulk_quota_status_cached(
        self,
        clean_ids: tuple[str, ...],
    ) -> dict[str, dict[str, Any]]:
        with _scoped_pulsarr_deadline() as deadline:
            int_ids = [int(uid) for uid in clean_ids if uid.isdigit()]
            if int_ids:
                try:
                    payload = await self.post(
                        "/v1/quota/users/status/bulk",
                        json={"userIds": int_ids},
                    )
                    parsed = self._parse_bulk_quota_response(payload, list(clean_ids))
                    if parsed:
                        return parsed
                except IntegrationError as exc:
                    if (
                        isinstance(exc, (CircuitBreakerOpenError, ServiceMaintenanceError))
                        or exc.status_code not in _BULK_FALLBACK_STATUS_CODES
                    ):
                        raise
                    log.debug(
                        "Pulsarr bulk quota endpoint unavailable (%s); falling back per user",
                        exc,
                    )

            reason = self.unavailable_reason()
            if reason == "maintenance":
                log.debug("Pulsarr quota fallback skipped (maintenance mode)")
                raise ServiceMaintenanceError(self.name)
            if reason == "circuit_breaker_open":
                exc = self._breaker_open_error(self.breaker.retry_after())
                log.debug("Pulsarr quota fallback skipped (circuit breaker open): %s", exc)
                raise exc

            async def _fetch_one(uid: str) -> dict[str, Any]:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise _BulkQuotaDeadlineExceeded(
                        self.name,
                        "request timed out: quota fallback deadline exceeded",
                    )
                try:
                    result = await asyncio.wait_for(
                        self.get_user_limit_summary(uid, include_watchlist=False),
                        timeout=remaining,
                    )
                except (CircuitBreakerOpenError, ServiceMaintenanceError):
                    raise
                except TimeoutError as exc:
                    raise _BulkQuotaDeadlineExceeded(
                        self.name,
                        "request timed out: quota fallback deadline exceeded",
                    ) from exc
                except IntegrationError as exc:
                    if time.monotonic() >= deadline:
                        raise _BulkQuotaDeadlineExceeded(
                            self.name,
                            "request timed out: quota fallback deadline exceeded",
                        ) from exc
                    raise
                if time.monotonic() >= deadline:
                    raise _BulkQuotaDeadlineExceeded(
                        self.name,
                        "request timed out: quota fallback deadline exceeded",
                    )
                return result

            outcome = await run_bounded_batch(
                clean_ids,
                _fetch_one,
                concurrency=_BULK_FALLBACK_CONCURRENCY,
                abort_exceptions=(
                    CircuitBreakerOpenError,
                    ServiceMaintenanceError,
                    _BulkQuotaDeadlineExceeded,
                ),
            )
        if outcome.aborted and outcome.aborted_by is not None:
            log.debug(
                "Pulsarr quota fallback aborted after %d/%d user(s): %s",
                len(outcome.succeeded),
                len(clean_ids),
                outcome.aborted_by,
            )
            raise outcome.aborted_by

        out: dict[str, dict[str, Any]] = {}
        first_error: Exception | None = None
        for entry in outcome.items:
            if entry.ok and isinstance(entry.value, dict):
                out[entry.item] = entry.value
            elif not entry.skipped:
                if isinstance(entry.error, Exception):
                    if first_error is None:
                        first_error = entry.error
                    log_integration_failure(
                        log,
                        f"Pulsarr quota fallback failed for user {entry.item}",
                        entry.error,
                        service=self.name,
                    )
                else:
                    log.warning(
                        "Pulsarr quota fallback failed for user %s: %s",
                        entry.item,
                        sanitize_error_message(entry.value),
                    )
        if not out:
            if first_error is not None:
                raise first_error
            raise _EmptyBulkQuotaResult
        return out

    @staticmethod
    def _parse_bulk_quota_response(
        payload: Any,
        requested_ids: list[str],
    ) -> dict[str, dict[str, Any]]:
        if not isinstance(payload, dict):
            return {}
        candidates = (
            payload.get("quotaStatuses")
            or payload.get("statuses")
            or payload.get("data")
            or payload.get("results")
            or payload.get("users")
            or payload
        )
        out: dict[str, dict[str, Any]] = {}
        if isinstance(candidates, dict):
            for uid in requested_ids:
                if uid in candidates and isinstance(candidates[uid], dict):
                    out[uid] = candidates[uid]
        elif isinstance(candidates, list):
            for entry in candidates:
                if not isinstance(entry, dict):
                    continue
                uid = str(entry.get("userId") or entry.get("user_id") or entry.get("id") or "").strip()
                if uid and uid in requested_ids:
                    if "quotaStatus" in entry and not ("movie" in entry or "show" in entry):
                        qs = entry.get("quotaStatus")
                        meter = _build_quota_meter(qs if isinstance(qs, dict) else None, 0)
                        exceeded = bool(meter and (meter["exceeded"] or meter["watchlist_cap_exceeded"]))
                        out[uid] = {
                            "movie": meter,
                            "show": meter,
                            "any_exceeded": exceeded,
                            "movie_exceeded": exceeded,
                            "show_exceeded": exceeded,
                        }
                    else:
                        out[uid] = entry
        return out

    async def get_user_requests_with_status(self, pulsarr_user_id: str) -> dict[str, Any]:
        """Return user's pending approvals and held watchlist items with partial-failure metadata."""
        overridden = getattr(self, "__dict__", {}).get("get_user_requests")
        if (
            overridden is not None
            and getattr(overridden, "__func__", overridden) is not PulsarrClient.get_user_requests
        ):
            items = await overridden(pulsarr_user_id)
            if isinstance(items, dict) and "items" in items:
                return items
            return {
                "items": items if isinstance(items, list) else [],
                "degraded": False,
                "degraded_reason": None,
                "failed_subcalls": [],
            }

        approval_res, watchlist_res = await asyncio.gather(
            self.get_approval_requests(),
            self.get_user_watchlist(pulsarr_user_id),
            return_exceptions=True,
        )
        if isinstance(approval_res, Exception) and isinstance(watchlist_res, Exception):
            raise approval_res

        failed_subcalls: list[str] = []
        failure_reasons: list[str] = []

        if isinstance(approval_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr approval requests fetch failed for {pulsarr_user_id}",
                approval_res,
                service=self.name,
            )
            failed_subcalls.append("approval_requests")
            failure_reasons.append(sanitized)
            requests_raw: list[dict] = []
        else:
            requests_raw = approval_res or []

        if isinstance(watchlist_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr watchlist fetch failed for {pulsarr_user_id}",
                watchlist_res,
                service=self.name,
            )
            failed_subcalls.append("watchlist")
            failure_reasons.append(sanitized)
            watchlist_raw: list[dict] = []
        else:
            watchlist_raw = watchlist_res or []

        combined: list[dict] = []
        seen_keys: set[str] = set()
        seen_titles: set[str] = set()

        for r in requests_raw:
            if str(r.get("userId")) != str(pulsarr_user_id):
                continue
            title = str(r.get("contentTitle") or "").strip()
            rating_key = r.get("ratingKey") or r.get("key") or r.get("rating_key")
            rk_str = str(rating_key).strip() if rating_key is not None else ""
            if rk_str:
                seen_keys.add(rk_str)
            if title:
                seen_titles.add(title.lower())
            combined.append(
                {
                    "title": r.get("contentTitle"),
                    "media_type": r.get("contentType"),
                    "rating_key": rk_str or None,
                    "status": r.get("status"),
                    "resolved": r.get("status") in _RESOLVED_STATES,
                    "reason": r.get("approvalReason"),
                    "notes": r.get("approvalNotes"),
                    "created_at": r.get("createdAt"),
                    "expires_at": r.get("expiresAt"),
                }
            )

        for w in watchlist_raw:
            wl_status = str(w.get("status") or "").strip().lower()
            if wl_status not in _PENDING_WATCHLIST_STATUSES:
                continue
            title = str(w.get("title") or w.get("contentTitle") or "").strip()
            rating_key = w.get("rating_key") or w.get("ratingKey") or w.get("key")
            rk_str = str(rating_key).strip() if rating_key is not None else ""
            if (rk_str and rk_str in seen_keys) or (title and title.lower() in seen_titles):
                continue
            if rk_str:
                seen_keys.add(rk_str)
            if title:
                seen_titles.add(title.lower())
            combined.append(
                {
                    "title": title or None,
                    "media_type": _normalize_media_type(
                        w.get("media_type") or w.get("contentType") or w.get("type")
                    ),
                    "rating_key": rk_str or None,
                    "status": wl_status,
                    "resolved": False,
                    "reason": w.get("reason") or w.get("holdReason") or wl_status,
                    "notes": w.get("notes"),
                    "created_at": w.get("createdAt") or w.get("addedAt"),
                    "expires_at": w.get("expiresAt"),
                }
            )

        degraded = bool(failed_subcalls)
        degraded_reason: str | None = None
        if failed_subcalls:
            unique_reasons = list(dict.fromkeys(r for r in failure_reasons if r))
            degraded_reason = sanitize_error_message(
                "; ".join(unique_reasons) if unique_reasons else "Partial Pulsarr requests failure"
            )
        return {
            "items": combined,
            "degraded": degraded,
            "degraded_reason": degraded_reason,
            "failed_subcalls": failed_subcalls,
        }

    async def get_user_requests(self, pulsarr_user_id: str) -> list[dict]:
        """This user's pending approvals and held watchlist items, normalised for the agent."""
        result = await self.get_user_requests_with_status(pulsarr_user_id)
        return result["items"]

    async def get_user_limit_summary(
        self,
        pulsarr_user_id: str,
        include_watchlist: bool = True,
    ) -> dict[str, Any]:
        """Fetch per-type quota meters, held counts, and optionally normalized watchlist state."""
        if include_watchlist:
            sub_results = await asyncio.gather(
                self.get_quota_status(pulsarr_user_id, content_type="movie"),
                self.get_quota_status(pulsarr_user_id, content_type="show"),
                self.get_pending_held_count(pulsarr_user_id),
                self.get_user_watchlist(pulsarr_user_id),
                return_exceptions=True,
            )
            movie_q_res, show_q_res, held_res, watchlist_res = sub_results
        else:
            sub_results = await asyncio.gather(
                self.get_quota_status(pulsarr_user_id, content_type="movie"),
                self.get_quota_status(pulsarr_user_id, content_type="show"),
                self.get_pending_held_count(pulsarr_user_id),
                return_exceptions=True,
            )
            movie_q_res, show_q_res, held_res = sub_results
            watchlist_res: Any = []

        if all(isinstance(res, Exception) for res in sub_results):
            raise sub_results[0]

        failed_subcalls: list[str] = []
        failure_reasons: list[str] = []

        if isinstance(movie_q_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr movie quota fetch failed for {pulsarr_user_id}",
                movie_q_res,
                service=self.name,
            )
            failed_subcalls.append("movie_quota")
            failure_reasons.append(sanitized)
            movie_q: dict[str, Any] | None = None
        else:
            movie_q = movie_q_res if isinstance(movie_q_res, dict) else None

        if isinstance(show_q_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr show quota fetch failed for {pulsarr_user_id}",
                show_q_res,
                service=self.name,
            )
            failed_subcalls.append("show_quota")
            failure_reasons.append(sanitized)
            show_q: dict[str, Any] | None = None
        else:
            show_q = show_q_res if isinstance(show_q_res, dict) else None

        if isinstance(held_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr held count fetch failed for {pulsarr_user_id}",
                held_res,
                service=self.name,
            )
            failed_subcalls.append("pending_held_count")
            failure_reasons.append(sanitized)
            held_counts = {"movie": 0, "show": 0}
        else:
            held_counts = held_res if isinstance(held_res, dict) else {"movie": 0, "show": 0}

        if isinstance(watchlist_res, Exception):
            sanitized = log_integration_failure(
                log,
                f"Pulsarr watchlist fetch failed for {pulsarr_user_id}",
                watchlist_res,
                service=self.name,
            )
            failed_subcalls.append("watchlist")
            failure_reasons.append(sanitized)
            watchlist_raw: list[dict] = []
        else:
            watchlist_raw = watchlist_res if isinstance(watchlist_res, list) else []

        held_movie = int(held_counts.get("movie") or 0)
        held_show = int(held_counts.get("show") or 0)

        movie = _build_quota_meter(movie_q, held_movie)
        show = _build_quota_meter(show_q, held_show)

        movie_exceeded = bool(movie and (movie["exceeded"] or movie["watchlist_cap_exceeded"]))
        show_exceeded = bool(show and (show["exceeded"] or show["watchlist_cap_exceeded"]))
        any_exceeded = movie_exceeded or show_exceeded or (held_movie + held_show > 0)

        normalized_watchlist: list[dict[str, Any]] = []
        for raw in watchlist_raw:
            if not isinstance(raw, dict):
                continue
            rk = raw.get("rating_key") or raw.get("ratingKey") or raw.get("key")
            status = normalize_watchlist_status(raw.get("status"))
            entry: dict[str, Any] = {
                "title": str(raw.get("title") or raw.get("contentTitle") or "").strip(),
                "media_type": _normalize_media_type(
                    raw.get("media_type") or raw.get("contentType") or raw.get("type")
                ),
                "rating_key": str(rk) if rk is not None else None,
                "status": status,
                "thumb": _normalize_thumb(raw.get("thumb")),
            }
            if raw.get("year") is not None:
                entry["year"] = raw.get("year")
            normalized_watchlist.append(entry)

        pending_items = [
            item
            for item in normalized_watchlist
            if item["status"] in _PENDING_WATCHLIST_STATUSES
        ]

        summary: dict[str, Any] = {
            "movie": movie,
            "show": show,
            "any_exceeded": any_exceeded,
            "movie_exceeded": movie_exceeded,
            "show_exceeded": show_exceeded,
            "pending_items": pending_items,
            "watchlist_items": normalized_watchlist,
        }
        if failed_subcalls:
            unique_reasons = list(dict.fromkeys(r for r in failure_reasons if r))
            degraded_reason = sanitize_error_message(
                "; ".join(unique_reasons) if unique_reasons else "Partial Pulsarr quota failure"
            )
            summary["degraded"] = True
            summary["degraded_reason"] = degraded_reason
            summary["failed_subcalls"] = failed_subcalls
        return summary


async def resolve_pulsarr_user_id(
    user: User,
    *,
    raise_on_error: bool = False,
) -> str | None:
    """Look up the Pulsarr user id for `user` without touching any DB session.

    Returns the stored id when present, otherwise asks Pulsarr. Safe to run
    inside an `asyncio.gather` alongside other work; callers persist the result.
    When `raise_on_error=True`, lookup exceptions propagate instead of
    collapsing to `None`.
    """
    if getattr(user, "pulsarr_user_id", None):
        return str(user.pulsarr_user_id)
    if not pulsarr.configured:
        return None
    try:
        rec = await pulsarr.find_user(user.username, getattr(user, "plex_uuid", None))
    except Exception as exc:  # noqa: BLE001 - best-effort user resolution
        if raise_on_error:
            raise
        log_integration_failure(
            log,
            f"Could not resolve Pulsarr user id for {getattr(user, 'username', '?')}",
            exc,
            service=pulsarr.name,
        )
        return None
    if rec and rec.get("id") is not None:
        return str(rec["id"])
    return None


async def ensure_pulsarr_user_id(
    user: User,
    session: Session | None = None,
    *,
    session_factory: Any = None,
    raise_on_error: bool = False,
) -> str | None:
    """Resolve and persist `user.pulsarr_user_id` lazily if missing."""
    if getattr(user, "pulsarr_user_id", None):
        return str(user.pulsarr_user_id)
    pid = await resolve_pulsarr_user_id(user, raise_on_error=raise_on_error)
    if not pid:
        return None
    from app.db import run_with_session
    from app.models import User as UserModel

    user_id = getattr(user, "id", None)
    username = getattr(user, "username", "?")

    def _persist_pid(db_session: Session) -> str | None:
        try:
            db_user = db_session.get(UserModel, user_id) if user_id is not None else None
            if db_user is not None:
                db_user.pulsarr_user_id = pid
                db_session.add(db_user)
            else:
                user.pulsarr_user_id = pid
                db_session.add(user)
            db_session.commit()
            return pid
        except Exception as exc:  # noqa: BLE001 - best-effort user resolution
            log.warning(
                "Could not persist Pulsarr user id for %s: %s",
                username,
                exc,
            )
            try:
                db_session.rollback()
            except Exception:  # noqa: BLE001
                pass
            return None

    persisted = await run_with_session(
        session,
        _persist_pid,
        session_factory=session_factory,
    )
    if persisted is not None:
        user.pulsarr_user_id = persisted
    return persisted


pulsarr = PulsarrClient()
