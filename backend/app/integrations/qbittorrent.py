"""qBittorrent Web API (v2) integration.

Provides live download telemetry, active torrent monitoring, transfer speeds,
and ETA calculation for MorpiceHub and its AI assistant.
"""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import logging
import math
import re
import time
from collections.abc import Iterable
from contextlib import AbstractContextManager
from typing import Any

from app.config import settings
from app.integrations.base import (
    TTL_LIVE,
    IntegrationError,
    ServiceClient,
    _request_deadline_var,
    async_ttl_cache,
    effective_request_deadline,
    format_transport_error,
    scoped_request_deadline,
)
from app.redaction import redact_secrets, sanitize_error_message
from app.resilience import run_bounded_batch

log = logging.getLogger(__name__)

QB_TORRENT_DELETE_CONCURRENCY = 5
QB_TORRENT_HASH_CHUNK_CONCURRENCY = 4

ACTIVE_DOWNLOAD_STATES = {
    "downloading",
    "stalledDL",
    "queuedDL",
    "checkingDL",
    "checkingUP",
    "checkingResumeData",
    "forcedDL",
    "metaDL",
    "forcedMetaDL",
    "allocating",
    "moving",
}

TORRENT_HASH_CHUNK_SIZE = 50
NON_SEEDING_TORRENT_FILTERS = ("downloading", "paused", "errored", "moving", "checking")
_PARSED_SCOPED_CACHE_MAXSIZE = 64

# Auth-failure guard: pause login attempts strictly below qBittorrent's default
# MaxAuthenticationFailCount=5 IP ban threshold.
AUTH_FAILURE_THRESHOLD = 3
AUTH_FAILURE_COOLDOWN = 60.0

# Total monotonic deadline budget for a single request_qb() call (initial login,
# primary request, optional re-login, and retry) so worst-case latency stays
# strictly below the frontend's 15s DEFAULT_TIMEOUT_MS window.
QB_REQUEST_DEADLINE_SECONDS = 12.0

_qb_login_max_attempts_var: contextvars.ContextVar[int | None] = contextvars.ContextVar(
    "_qb_login_max_attempts_var", default=None
)


def _scoped_qb_deadline(
    seconds: float = QB_REQUEST_DEADLINE_SECONDS,
) -> AbstractContextManager[float]:
    """Scope a shared monotonic deadline in `_request_deadline_var`, honoring any outer deadline."""
    return scoped_request_deadline(seconds)


def _normalize_hashes(hashes: Iterable[str] | None) -> tuple[str, ...] | None:
    """Normalize a collection of torrent hashes into a sorted, deduplicated tuple.

    Returns ``None`` when ``hashes`` is ``None`` (unfiltered), or a tuple of
    lowercased, stripped, non-empty hashes (possibly empty ``()`` when an empty
    collection was explicitly provided).
    """
    if hashes is None:
        return None
    items = (hashes,) if isinstance(hashes, str) else hashes
    normalized = {
        cleaned
        for raw in items
        if raw is not None and (cleaned := str(raw).strip().lower())
    }
    return tuple(sorted(normalized))


def merge_torrents_by_hash(*batches: Iterable[Any]) -> list[dict[str, Any]]:
    """Merge torrent batches into a fresh list, deduplicated by lowercased hash.

    Non-dict items are skipped, non-empty hashes are normalized via
    ``str(torrent.get("hash") or "").strip().lower()`` with first-seen
    precedence, and hashless/blank-hash dicts are retained without
    deduplication.
    """
    merged: list[dict[str, Any]] = []
    seen_hashes: set[str] = set()
    for batch in batches:
        for torrent in batch:
            if not isinstance(torrent, dict):
                continue
            h = str(torrent.get("hash") or "").strip().lower()
            if h:
                if h in seen_hashes:
                    continue
                seen_hashes.add(h)
            merged.append(torrent)
    return merged


NUM_EQUIV = {
    "1": "one",
    "one": "1",
    "i": "1",
    "2": "two",
    "two": "2",
    "ii": "2",
    "3": "three",
    "three": "3",
    "iii": "3",
    "4": "four",
    "four": "4",
    "iv": "4",
    "5": "five",
    "five": "5",
    "v": "5",
}

COMMON_ARTICLES = {
    "the",
    "a",
    "an",
    "of",
    "and",
    "το",
    "τον",
    "την",
    "τα",
    "ο",
    "η",
    "οι",
    "τους",
    "τις",
    "στο",
    "στη",
    "στον",
    "στην",
    "για",
}


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        if val is None:
            return default
        f = float(val)
        if f != f:  # NaN
            return default
        return int(f)
    except (ValueError, TypeError):
        return default


def _optional_epoch(val: Any) -> int | None:
    """Parse a positive Unix epoch timestamp, returning None if absent or non-positive."""
    if isinstance(val, bool):
        return None
    parsed = _safe_int(val, default=0)
    return parsed if parsed > 0 else None


def normalize_state(raw_state: str) -> str:
    """Normalize qBittorrent states into consistent user-facing categories."""
    raw = (raw_state or "").strip()
    if raw in {"downloading", "forcedDL", "metaDL", "forcedMetaDL"}:
        return "downloading"
    if raw == "stalledDL":
        return "stalled"
    if raw in {"pausedDL", "stoppedDL"}:
        return "paused"
    if raw in {"queuedDL", "queuedUP"}:
        return "queued"
    if raw in {"checkingDL", "checkingUP", "checkingResumeData"}:
        return "checking"
    if raw in {"uploading", "stalledUP", "forcedUP"}:
        return "seeding"
    if raw in {"pausedUP", "stoppedUP"}:
        return "completed"
    if raw in {"error", "missingFiles"}:
        return "error"
    if raw in {"allocating", "moving"}:
        return raw
    return raw.lower() if raw else "unknown"


def format_speed(bytes_per_sec: int | float | None) -> str:
    """Format bytes/second into human-readable speed string."""
    try:
        bps = max(0.0, float(bytes_per_sec or 0))
        if bps != bps:
            return "0 B/s"
    except (ValueError, TypeError):
        return "0 B/s"

    if bps >= 1024 * 1024 * 1024:
        return f"{bps / (1024**3):.2f} GB/s"
    if bps >= 1024 * 1024:
        return f"{bps / (1024**2):.1f} MB/s"
    if bps >= 1024:
        return f"{bps / 1024:.0f} KB/s"
    return f"{int(bps)} B/s"


def format_size(size_bytes: int | float | None) -> str:
    """Format bytes into human-readable size string."""
    try:
        b = max(0.0, float(size_bytes or 0))
        if b != b:
            return "0 B"
    except (ValueError, TypeError):
        return "0 B"

    if b >= 1024 * 1024 * 1024:
        return f"{b / (1024**3):.2f} GB"
    if b >= 1024 * 1024:
        return f"{b / (1024**2):.1f} MB"
    if b >= 1024:
        return f"{b / 1024:.0f} KB"
    return f"{int(b)} B"


def format_eta(seconds: int | float | None) -> str:
    """Format seconds into human-readable countdown string.

    qBittorrent uses 8,640,000 (100 days) to signify infinite/unknown ETA.
    """
    if seconds is None:
        return "unknown"
    try:
        sec = int(float(seconds))
    except (ValueError, TypeError):
        return "unknown"

    if sec <= 0 or sec >= 8_640_000:
        return "unknown"
    if sec < 60:
        return f"{sec}s"
    minutes = sec // 60
    rem_sec = sec % 60
    if minutes < 60:
        return f"{minutes}m {rem_sec}s" if rem_sec else f"{minutes}m"
    hours = minutes // 60
    rem_min = minutes % 60
    if hours < 24:
        return f"{hours}h {rem_min}m" if rem_min else f"{hours}h"
    days = hours // 24
    rem_hours = hours % 24
    return f"{days}d {rem_hours}h" if rem_hours else f"{days}d"


def normalize_progress(raw_progress: float | int | None) -> float:
    """Normalize progress to percentage 0.0 - 100.0."""
    if raw_progress is None:
        return 0.0
    try:
        val = float(raw_progress)
        if val != val:
            return 0.0
    except (ValueError, TypeError):
        return 0.0

    if val <= 1.0 and val > 0:
        val = val * 100.0
    return round(max(0.0, min(100.0, val)), 1)


class QBittorrentClient(ServiceClient):
    name = "qbittorrent"

    def __init__(
        self,
        base_url: str | None = None,
        username: str | None = None,
        password: str | None = None,
    ) -> None:
        super().__init__(base_url or settings.qbittorrent_url)
        self.username = username if username is not None else settings.qbittorrent_username
        self.password = password if password is not None else settings.qbittorrent_password
        self._sid: str | None = None
        self._auth_lock: asyncio.Lock | None = None
        self._auth_failures: int = 0
        self._auth_cooldown_until: float | None = None
        self._failed_relogin_sid: str | None = None
        self._failed_relogin_error: Exception | None = None
        self._auth_credential_fingerprint: str = self._credential_fingerprint()
        self._parsed_torrents_source: list[dict] | None = None
        self._parsed_torrents_cache: list[dict[str, Any]] | None = None
        self._parsed_scoped_cache: dict[
            tuple[str | None, tuple[str, ...] | None],
            tuple[list[dict], list[dict[str, Any]]],
        ] = {}

    @property
    def configured(self) -> bool:
        return bool(self.base_url)

    def _get_auth_lock(self) -> asyncio.Lock:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.Lock()
        if self._auth_lock is None or getattr(self._auth_lock, "_loop", None) not in (None, loop):
            self._auth_lock = asyncio.Lock()
        return self._auth_lock

    def _credential_fingerprint(self) -> str:
        """Hash current connection/credential tuple without storing raw secrets."""
        payload = f"{self.base_url or ''}\x00{self.username or ''}\x00{self.password or ''}"
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    def _sync_auth_credentials(self) -> None:
        """Reset auth cooldown automatically when qBittorrent credentials or URL change."""
        current = self._credential_fingerprint()
        if current != self._auth_credential_fingerprint:
            self._auth_credential_fingerprint = current
            self._auth_failures = 0
            self._auth_cooldown_until = None
            self._failed_relogin_sid = None
            self._failed_relogin_error = None

    def reset_auth_backoff(self) -> None:
        """Clear auth-failure cooldown state (used on recovery, reload, or tests)."""
        self._auth_failures = 0
        self._auth_cooldown_until = None
        self._failed_relogin_sid = None
        self._failed_relogin_error = None
        self._auth_credential_fingerprint = self._credential_fingerprint()

    def has_active_recovery_state(self) -> bool:
        """Return True when circuit breaker or auth-failure backoff state is active."""
        return (
            super().has_active_recovery_state()
            or self._auth_failures > 0
            or self._auth_cooldown_until is not None
        )

    def reset_recovery_state(self) -> None:
        """Reset both circuit breaker and auth-failure cooldown before recovery probing."""
        super().reset_recovery_state()
        self.reset_auth_backoff()

    def _check_auth_cooldown(self) -> None:
        """Fail fast with HTTP 403 while login attempts are paused after auth failures."""
        self._sync_auth_credentials()
        if self._auth_cooldown_until is None:
            return
        remaining = self._auth_cooldown_until - time.monotonic()
        if remaining > 0:
            retry_s = max(1, math.ceil(remaining))
            raise IntegrationError(
                self.name,
                f"Authentication paused after repeated failures (retry in {retry_s}s)",
                status_code=403,
            )
        # Cooldown elapsed: allow a single probe attempt. Keep _auth_failures at
        # threshold so a failed probe re-enters cooldown immediately rather than
        # burning another full burst of failures toward qBittorrent's IP ban limit.
        self._auth_cooldown_until = None

    def _record_auth_failure(self) -> None:
        self._auth_failures += 1
        if self._auth_failures >= AUTH_FAILURE_THRESHOLD:
            self._auth_cooldown_until = time.monotonic() + AUTH_FAILURE_COOLDOWN
            log.warning(
                "[%s] pausing login attempts for %ds after %d consecutive authentication failures",
                self.name,
                int(AUTH_FAILURE_COOLDOWN),
                self._auth_failures,
            )

    def _record_auth_success(self) -> None:
        self._auth_failures = 0
        self._auth_cooldown_until = None
        self._failed_relogin_sid = None
        self._failed_relogin_error = None
        self._auth_credential_fingerprint = self._credential_fingerprint()

    def _auth_headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self._sid:
            headers["Cookie"] = f"SID={self._sid}"
        return headers

    async def _login(
        self,
        *,
        deadline: float | None = None,
        max_attempts: int | None = None,
    ) -> bool:
        """Authenticate with qBittorrent WebUI API v2 and store the SID cookie."""
        base = self._require()
        if not self.username:
            # If no username configured, assume auth is bypassed (e.g. localhost/LAN whitelist)
            return True

        self._check_auth_cooldown()

        url = f"{base}/api/v2/auth/login"
        data = {
            "username": self.username,
            "password": self.password or "",
        }

        effective_deadline = effective_request_deadline(deadline)
        effective_max_attempts = (
            max_attempts if max_attempts is not None else _qb_login_max_attempts_var.get()
        )

        try:
            response = await self._send(
                "POST",
                url,
                data=data,
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                deadline=effective_deadline,
                max_attempts=effective_max_attempts,
                record_breaker_success=False,
            )
        except IntegrationError:
            raise
        except Exception as exc:
            raise IntegrationError(
                self.name,
                format_transport_error(exc, prefix="login request failed"),
            ) from exc

        if response.status_code == 403 or response.text.strip() == "Fails.":
            self._sid = None
            self._record_auth_failure()
            raise IntegrationError(
                self.name,
                "Authentication failed: invalid username or password",
                status_code=403,
            )

        if response.status_code >= 400:
            detail = sanitize_error_message(response.text[:4000])
            msg = (
                f"Authentication HTTP {response.status_code}: {detail}"
                if detail
                else f"Authentication HTTP {response.status_code}"
            )
            raise IntegrationError(
                self.name,
                msg,
                status_code=response.status_code,
            )

        # Extract SID from cookies or Set-Cookie header
        sid = response.cookies.get("SID")
        if not sid:
            set_cookie = response.headers.get("set-cookie", "")
            match = re.search(r"SID=([^;]+)", set_cookie)
            if match:
                sid = match.group(1)

        self._sid = sid
        self._record_auth_success()
        self.breaker.record_success()
        log.debug("qBittorrent authentication successful (SID acquired: %s)", bool(sid))
        return True

    async def _ensure_auth(self, *, deadline: float | None = None) -> bool:
        """Ensure an active session exists; returns True if a fresh login occurred."""
        if not self.username:
            return False
        self._sync_auth_credentials()
        if self._sid:
            return False
        async with self._get_auth_lock():
            self._sync_auth_credentials()
            if not self._sid:
                if deadline is not None:
                    effective = effective_request_deadline(deadline)
                    token = _request_deadline_var.set(effective)
                    try:
                        await self._login()
                    finally:
                        _request_deadline_var.reset(token)
                else:
                    await self._login()
                return True
        return False

    async def request_qb(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        data: Any = None,
        json_body: Any = None,
    ) -> Any:
        """Make an authenticated request to qBittorrent with session cookie and re-login retry."""
        base = self._require()
        with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS) as deadline:
            logged_in = bool(await self._ensure_auth())

            url = f"{base}{path}"
            used_sid = self._sid
            headers = self._auth_headers()

            try:
                response = await self._send(
                    method,
                    url,
                    params=params,
                    data=data,
                    json=json_body,
                    headers=headers,
                    deadline=deadline,
                )
            except (IntegrationError, Exception) as exc:
                # Let transport/timeout exceptions propagate as IntegrationError
                if not isinstance(exc, IntegrationError):
                    raise IntegrationError(self.name, format_transport_error(exc)) from exc
                raise

            # If session expired or unauthorized, attempt re-login once within the
            # remaining deadline budget — unless _ensure_auth already logged in
            # during this same call.
            if (
                response.status_code in {401, 403}
                and self.username
                and not logged_in
                and deadline - time.monotonic() > 0
            ):
                refreshed = False
                async with self._get_auth_lock():
                    self._sync_auth_credentials()
                    if self._sid is not None and self._sid != used_sid:
                        refreshed = True
                    elif (
                        used_sid is not None
                        and self._failed_relogin_sid == used_sid
                        and self._failed_relogin_error is not None
                    ):
                        raise self._failed_relogin_error
                    elif self._sid is None or self._sid == used_sid:
                        if deadline - time.monotonic() > 0:
                            log.info(
                                "qBittorrent session expired or unauthorized, re-authenticating..."
                            )
                            self._sid = None
                            self._failed_relogin_sid = None
                            self._failed_relogin_error = None
                            attempts_token = _qb_login_max_attempts_var.set(1)
                            try:
                                await self._login()
                            except Exception as exc:
                                if used_sid is not None:
                                    self._failed_relogin_sid = used_sid
                                    self._failed_relogin_error = exc
                                raise
                            finally:
                                _qb_login_max_attempts_var.reset(attempts_token)
                            refreshed = True

                if refreshed and deadline - time.monotonic() > 0:
                    headers = self._auth_headers()
                    try:
                        response = await self._send(
                            method,
                            url,
                            params=params,
                            data=data,
                            json=json_body,
                            headers=headers,
                            deadline=deadline,
                            max_attempts=1,
                        )
                    except IntegrationError:
                        raise
                    except Exception as exc:
                        raise IntegrationError(
                            self.name,
                            format_transport_error(exc, prefix="retry failed"),
                        ) from exc

        if response.status_code >= 400:
            detail = sanitize_error_message(response.text[:4000])
            msg = f"HTTP {response.status_code}: {detail}" if detail else f"HTTP {response.status_code}"
            raise IntegrationError(
                self.name,
                msg,
                status_code=response.status_code,
            )

        if not response.content:
            return None

        # Some endpoints return plain text (e.g. version)
        content_type = response.headers.get("content-type", "")
        if "application/json" in content_type:
            try:
                return response.json()
            except ValueError as exc:
                raise IntegrationError(self.name, "response was not valid JSON") from exc

        try:
            return response.json()
        except ValueError:
            return response.text

    async def healthcheck(self) -> Any:
        """Check reachability live by fetching global transfer info."""
        data = await self.request_qb("GET", "/api/v2/transfer/info")
        return data if isinstance(data, dict) else {}

    @async_ttl_cache(ttl=TTL_LIVE)
    async def get_transfer_info(self) -> dict:
        """Fetch global transfer speeds and statistics."""
        data = await self.request_qb("GET", "/api/v2/transfer/info")
        return data if isinstance(data, dict) else {}

    async def _fetch_torrents_request(
        self,
        filter_status: str | None = None,
        hashes: tuple[str, ...] | None = None,
    ) -> list[dict]:
        params: dict[str, str] = {}
        if filter_status:
            params["filter"] = filter_status
        if hashes:
            params["hashes"] = "|".join(hashes)
        data = await self.request_qb("GET", "/api/v2/torrents/info", params=params)
        return data if isinstance(data, list) else []

    @async_ttl_cache(ttl=TTL_LIVE)
    async def _get_torrents_cached(
        self,
        filter_status: str | None = None,
        hashes: tuple[str, ...] | None = None,
    ) -> list[dict]:
        if not hashes or len(hashes) <= TORRENT_HASH_CHUNK_SIZE:
            return await self._fetch_torrents_request(filter_status, hashes)

        with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS) as deadline:
            await self._ensure_auth()
            chunks = [
                hashes[i : i + TORRENT_HASH_CHUNK_SIZE]
                for i in range(0, len(hashes), TORRENT_HASH_CHUNK_SIZE)
            ]
            outcome = await run_bounded_batch(
                chunks,
                lambda chunk: self._fetch_torrents_request(filter_status, chunk),
                concurrency=QB_TORRENT_HASH_CHUNK_CONCURRENCY,
                deadline=deadline,
            )
        if outcome.aborted and outcome.aborted_by is not None:
            raise outcome.aborted_by
        if outcome.has_errors:
            raise outcome.errors[0].error  # type: ignore[misc]
        if outcome.skipped_count > 0:
            raise IntegrationError(self.name, "request timed out: deadline exceeded")
        batches = outcome.values
        return merge_torrents_by_hash(*batches)

    async def get_torrents(
        self,
        filter_status: str | None = None,
        hashes: Iterable[str] | None = None,
    ) -> list[dict]:
        """Fetch torrents list, optionally filtered by status and/or hash collection."""
        norm_filter = (filter_status or "").strip() or None
        norm_hashes = _normalize_hashes(hashes)
        if norm_hashes is not None and not norm_hashes:
            return []
        return await self._get_torrents_cached(norm_filter, norm_hashes)

    get_torrents.cache_clear = _get_torrents_cached.cache_clear  # type: ignore[attr-defined]
    get_torrents.cache_get = _get_torrents_cached.cache_get  # type: ignore[attr-defined]
    get_torrents.cache_set = _get_torrents_cached.cache_set  # type: ignore[attr-defined]

    def _parse_torrent(self, torrent: dict) -> dict[str, Any]:
        """Convert a raw qBittorrent torrent object into a sanitized, standardized dict."""
        raw_state = str(torrent.get("state") or "")
        state = normalize_state(raw_state)
        progress = normalize_progress(torrent.get("progress"))
        dlspeed = _safe_int(torrent.get("dlspeed"))
        upspeed = _safe_int(torrent.get("upspeed"))
        eta_raw = _safe_int(torrent.get("eta"), default=-1)
        valid_eta = eta_raw if 0 < eta_raw < 8_640_000 else None

        size = _safe_int(torrent.get("total_size") or torrent.get("size"))
        downloaded = _safe_int(torrent.get("downloaded") or torrent.get("completed"))
        raw_seeds = torrent.get("num_seeds")
        if raw_seeds is None:
            raw_seeds = torrent.get("num_complete")
        seeds = _safe_int(raw_seeds)
        raw_peers = torrent.get("num_leechs")
        if raw_peers is None:
            raw_peers = torrent.get("num_incomplete")
        peers = _safe_int(raw_peers)

        return {
            "hash": str(torrent.get("hash") or ""),
            "name": str(torrent.get("name") or "Unknown"),
            "progress": progress,
            "download_speed": dlspeed,
            "download_speed_human": format_speed(dlspeed),
            "upload_speed": upspeed,
            "upload_speed_human": format_speed(upspeed),
            "eta": valid_eta,
            "eta_human": format_eta(valid_eta),
            "state": state,
            "raw_state": raw_state,
            "size": size,
            "size_human": format_size(size),
            "downloaded": downloaded,
            "downloaded_human": format_size(downloaded),
            "seeds": seeds,
            "peers": peers,
            "added_on": _optional_epoch(torrent.get("added_on")),
            "last_activity": _optional_epoch(torrent.get("last_activity")),
            "completion_on": _optional_epoch(torrent.get("completion_on")),
        }

    async def get_download_telemetry(self) -> dict[str, Any]:
        """Full telemetry payload including active downloads and global transfer metrics."""
        with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS):
            await self._ensure_auth()
            transfer, parsed_torrents = await asyncio.gather(
                self.get_transfer_info(),
                self.get_non_seeding_torrents_summary(),
            )

        dl_speed = _safe_int(transfer.get("dl_info_speed"))
        up_speed = _safe_int(transfer.get("up_info_speed"))

        # Active downloads are torrents that are currently downloading, stalled, queued, checking, moving, or pausedDL
        # Torrents that are 100% complete and seeding/pausedUP are excluded.
        active_downloads = [
            t
            for t in parsed_torrents
            if t["raw_state"] in ACTIVE_DOWNLOAD_STATES
            or (t["progress"] < 100.0 and t["state"] not in {"completed", "seeding"})
        ]

        # Sort by active downloading first, active non-paused next, then progress descending, then speed
        active_downloads.sort(
            key=lambda t: (
                t["state"] == "downloading",
                t["state"] != "paused",
                t["progress"],
                t["download_speed"],
            ),
            reverse=True,
        )

        return {
            "available": True,
            "active_count": len(active_downloads),
            "total_download_speed": dl_speed,
            "total_download_speed_human": format_speed(dl_speed),
            "total_upload_speed": up_speed,
            "total_upload_speed_human": format_speed(up_speed),
            "connection_status": str(transfer.get("connection_status") or "unknown"),
            "downloads": active_downloads,
        }

    async def get_non_seeding_torrents_summary(self) -> list[dict[str, Any]]:
        """Return parsed summaries for non-seeding torrents (downloading, paused, errored, moving, checking).

        Queries ``NON_SEEDING_TORRENT_FILTERS`` in parallel and deduplicates
        torrents by lowercased hash. Callers must not mutate the returned dicts
        in place.
        """
        with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS):
            await self._ensure_auth()
            batches = await asyncio.gather(
                *(
                    self.get_torrents_summary(filter_status=status)
                    for status in NON_SEEDING_TORRENT_FILTERS
                )
            )
        return merge_torrents_by_hash(*batches)

    async def get_torrents_summary(
        self,
        *,
        filter_status: str | None = None,
        hashes: Iterable[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Return parsed summaries for a scoped subset of torrents.

        Memoizes parsed dicts keyed by ``(norm_filter, norm_hashes)`` and the
        exact raw list object returned by ``get_torrents()``, so repeated calls
        within ``TTL_LIVE`` avoid re-parsing and ``get_torrents.cache_clear()``
        automatically invalidates the cache. Callers must not mutate the
        returned dicts in place.
        """
        norm_filter = (filter_status or "").strip() or None
        norm_hashes = _normalize_hashes(hashes)
        if norm_hashes is not None and not norm_hashes:
            return []
        raw = await self.get_torrents(filter_status=norm_filter, hashes=norm_hashes)
        cache_key = (norm_filter, norm_hashes)
        cached = self._parsed_scoped_cache.get(cache_key)
        if cached is not None and cached[0] is raw:
            return cached[1]
        parsed = [self._parse_torrent(t) for t in raw if isinstance(t, dict)]
        if len(self._parsed_scoped_cache) >= _PARSED_SCOPED_CACHE_MAXSIZE:
            oldest_key = next(iter(self._parsed_scoped_cache))
            self._parsed_scoped_cache.pop(oldest_key, None)
        self._parsed_scoped_cache[cache_key] = (raw, parsed)
        return parsed

    async def get_all_torrents_summary(self) -> list[dict[str, Any]]:
        """Return all torrents (active and completed) parsed.

        Memoizes parsed dicts keyed by the exact raw list object returned by
        `get_torrents()`, so repeated calls within `TTL_LIVE` avoid re-parsing
        and `get_torrents.cache_clear()` automatically invalidates the cache.
        Callers must not mutate the returned dicts in place.
        """
        raw = await self.get_torrents()
        if raw is self._parsed_torrents_source and self._parsed_torrents_cache is not None:
            return self._parsed_torrents_cache
        parsed = [self._parse_torrent(t) for t in raw if isinstance(t, dict)]
        self._parsed_torrents_source = raw
        self._parsed_torrents_cache = parsed
        return parsed

    async def find_download(self, query: str) -> dict[str, Any] | None:
        """Search torrent names for a given title or keyword.

        Prefers actively downloading items, followed by paused, stalled, and completed items.
        Handles Greek and English articles, digit-word equivalents ('2' <-> 'two'), and fuzzy matching.
        """
        if not query or not query.strip():
            return None

        clean_query = re.sub(r"[^\w\s]", " ", query.lower()).strip()
        query_words = clean_query.split()
        if not query_words:
            return None

        # Filter out common stop words / articles unless that leaves nothing
        sig_words = [w for w in query_words if w not in COMMON_ARTICLES] or query_words

        def word_matches(word: str, target_name_words: set[str], full_clean_name: str) -> bool:
            if word in target_name_words or word in full_clean_name:
                return True
            equiv = NUM_EQUIV.get(word)
            if equiv and (equiv in target_name_words or equiv in full_clean_name):
                return True
            return False

        all_items = await self.get_all_torrents_summary()
        scored_matches = []

        for item in all_items:
            clean_name = re.sub(r"[^\w\s]", " ", item["name"].lower())
            name_words = set(clean_name.split())

            matched_count = sum(
                1 for w in sig_words if word_matches(w, name_words, clean_name)
            )
            ratio = matched_count / len(sig_words)

            # Check for direct substring match if ratio was low
            if ratio < 0.5 and (clean_query in clean_name or clean_name in clean_query):
                ratio = 0.9

            if ratio < 0.5:
                continue

            # Prioritize: downloading (4) > stalled/queued/checking/moving (3) > paused (2) > seeding/completed (1)
            is_dl = item["state"] == "downloading"
            is_active = item["raw_state"] in ACTIVE_DOWNLOAD_STATES
            is_paused = item["state"] == "paused"
            state_priority = 4 if is_dl else (3 if is_active else (2 if is_paused else 1))

            score = (ratio, state_priority, item["download_speed"], item["progress"])
            scored_matches.append((score, item))

        if not scored_matches:
            return None

        scored_matches.sort(key=lambda pair: pair[0], reverse=True)
        return scored_matches[0][1]

    def _has_override(self, method_name: str, base_method: Any) -> bool:
        ov = self.__dict__.get(method_name)
        return (
            (ov is not None and getattr(ov, "__func__", ov) is not base_method)
            or getattr(type(self), method_name) is not base_method
        )

    async def delete_torrent(self, torrent_hash: str, delete_files: bool = True) -> bool:
        """Delete a torrent from qBittorrent by hash, optionally deleting downloaded data."""
        clean_hash = (torrent_hash or "").strip()
        if not clean_hash:
            return False
        data = {
            "hashes": clean_hash,
            "deleteFiles": "true" if delete_files else "false",
        }
        try:
            await self.request_qb("POST", "/api/v2/torrents/delete", data=data)
            self._clear_torrent_caches()
            return True
        except IntegrationError:
            raise
        except Exception as exc:
            log.warning(
                "[%s] Failed to delete torrent %s: %s",
                self.name,
                clean_hash,
                redact_secrets(str(exc)),
            )
            return False

    async def delete_torrents(
        self,
        torrent_hashes: Iterable[str],
        delete_files: bool = True,
    ) -> bool:
        """Bulk-delete torrents from qBittorrent with one pipe-separated POST."""
        normalized = _normalize_hashes(torrent_hashes)
        if not normalized:
            return False

        # Preserve compatibility when tests monkeypatch `delete_torrent` directly.
        if self._has_override("delete_torrent", QBittorrentClient.delete_torrent):
            async def _delete_one(h: str) -> bool:
                result = await self.delete_torrent(h, delete_files=delete_files)
                return result is not False

            outcome = await run_bounded_batch(
                normalized,
                _delete_one,
                concurrency=QB_TORRENT_DELETE_CONCURRENCY,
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
                        "[%s] Failed to delete torrent %s: %s",
                        self.name,
                        entry.item,
                        redact_secrets(str(entry.error)),
                    )
                return False
            if outcome.skipped_count > 0:
                log.warning(
                    "[%s] Bulk torrent delete stopped at deadline (%d deleted, %d skipped)",
                    self.name,
                    len(outcome.succeeded),
                    outcome.skipped_count,
                )
                return False
            return all(outcome.values)

        data = {
            "hashes": "|".join(normalized),
            "deleteFiles": "true" if delete_files else "false",
        }
        try:
            await self.request_qb("POST", "/api/v2/torrents/delete", data=data)
            self._clear_torrent_caches()
            return True
        except IntegrationError:
            raise
        except Exception as exc:
            log.warning(
                "[%s] Failed to bulk-delete %d torrent(s): %s",
                self.name,
                len(normalized),
                redact_secrets(str(exc)),
            )
            return False

    def _clear_torrent_caches(self) -> None:
        self._parsed_torrents_source = None
        self._parsed_torrents_cache = None
        self._parsed_scoped_cache.clear()
        for attr in ("get_torrents", "get_transfer_info"):
            fn = getattr(self, attr, None)
            if fn is not None and hasattr(fn, "cache_clear"):
                fn.cache_clear()

    async def resume_torrent(self, torrent_hash: str) -> bool:
        """Resume a paused torrent (handles qBittorrent v4 /resume and v5 /start)."""
        clean_hash = (torrent_hash or "").strip()
        if not clean_hash:
            return False
        data = {"hashes": clean_hash}
        try:
            with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS):
                try:
                    await self.request_qb("POST", "/api/v2/torrents/resume", data=data)
                except IntegrationError as exc:
                    if exc.status_code == 404:
                        await self.request_qb("POST", "/api/v2/torrents/start", data=data)
                    else:
                        raise
            self._clear_torrent_caches()
            return True
        except IntegrationError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "[%s] Failed to resume torrent %s: %s",
                self.name,
                clean_hash,
                redact_secrets(str(exc)),
            )
            return False

    async def reannounce_torrent(self, torrent_hash: str) -> bool:
        """Force reannounce to trackers for a torrent."""
        clean_hash = (torrent_hash or "").strip()
        if not clean_hash:
            return False
        try:
            await self.request_qb("POST", "/api/v2/torrents/reannounce", data={"hashes": clean_hash})
            self._clear_torrent_caches()
            return True
        except IntegrationError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "[%s] Failed to reannounce torrent %s: %s",
                self.name,
                clean_hash,
                redact_secrets(str(exc)),
            )
            return False

    async def get_speed_limits_mode(self) -> int | None:
        """Return 1 if Alternative Speed Limits are enabled, 0 if disabled, or None on failure."""
        if not self.configured:
            return None
        raw = await self.request_qb("GET", "/api/v2/transfer/speedLimitsMode")
        try:
            return int(str(raw).strip())
        except (TypeError, ValueError):
            return None

    async def set_speed_limits_mode(self, mode: int) -> bool:
        """Enable (mode=1) or disable (mode=0) Alternative Speed Limits in qBittorrent."""
        if not self.configured:
            return False
        target = 1 if int(mode) else 0
        with scoped_request_deadline(QB_REQUEST_DEADLINE_SECONDS):
            try:
                await self.request_qb("POST", "/api/v2/transfer/setSpeedLimitsMode", data={"mode": target})
                return True
            except IntegrationError as exc:
                if exc.status_code == 404:
                    current = await self.get_speed_limits_mode()
                    if current is not None and current != target:
                        await self.request_qb("POST", "/api/v2/transfer/toggleSpeedLimitsMode")
                    return True
                raise

    async def get_network_interfaces(self) -> list[dict[str, Any]]:
        """Return active network interfaces reported by qBittorrent."""
        if not self.configured:
            return []
        res = await self.request_qb("GET", "/api/v2/app/networkInterfaceList")
        return res if isinstance(res, list) else []

    async def get_preferences(self) -> dict[str, Any]:
        """Return qBittorrent application preferences."""
        if not self.configured:
            return {}
        res = await self.request_qb("GET", "/api/v2/app/preferences")
        return res if isinstance(res, dict) else {}

    async def set_preferences(self, prefs: dict[str, Any]) -> None:
        """Update qBittorrent application preferences via /api/v2/app/setPreferences."""
        if not self.configured or not prefs:
            return
        import json as _json

        await self.request_qb(
            "POST",
            "/api/v2/app/setPreferences",
            data={"json": _json.dumps(prefs)},
        )


qbittorrent = QBittorrentClient()

