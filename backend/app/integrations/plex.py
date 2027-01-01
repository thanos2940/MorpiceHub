"""Plex Media Server — library search and server identity.

Used as the authoritative answer to "is it actually on the server?". Radarr and
Sonarr know what they manage, but anything added to Plex by hand exists only
here, so we search both and merge.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import zipfile
from collections.abc import Iterable
from typing import Any

from app import __version__
from app.config import settings
from app.integrations.base import (
    TTL_METADATA,
    TTL_QUERY,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
    format_transport_error,
    is_service_in_maintenance,
    log_integration_failure,
    scoped_request_deadline,
)
from app.resilience import run_bounded_batch

log = logging.getLogger(__name__)

PLEX_TV = "https://plex.tv"
PLEX_DISCOVER = "https://discover.provider.plex.tv"

# Diagnostics archive downloads ask Plex to zip up recent server logs on the
# fly, which can easily exceed the 6s default read timeout on busy servers.
DIAGNOSTICS_LOG_TIMEOUT = 30.0

# Only fall back from a multi-key metadata batch to per-key lookups when Plex
# rejects the batch request with a client error (e.g. a deleted ratingKey or
# an overlong URL). Server errors, auth failures, and transport/timeout errors
# must re-raise immediately so we never amplify load on an unhealthy server.
_METADATA_BATCH_FALLBACK_STATUS_CODES = frozenset({400, 404, 414})

# Shared monotonic deadline for metadata batch + per-key fallback so callers
# (such as /requests/leaving-soon) stay strictly inside the 15s frontend budget.
PLEX_METADATA_BATCH_DEADLINE_SECONDS = 12.0


def client_identifier() -> str:
    """Stable per-install client id, required by Plex for the OAuth PIN flow.

    Derived from SESSION_SECRET so it survives restarts without needing its own
    config entry. Plex ties pending PINs to this value, so it must not change
    between issuing a PIN and redeeming it.
    """
    digest = hashlib.sha256(f"morpicehub:{settings.session_secret}".encode()).hexdigest()
    return f"morpicehub-{digest[:24]}"


def plex_client_headers(token: str | None = None) -> dict[str, str]:
    """The identification headers Plex expects on every request."""
    headers = {
        "Accept": "application/json",
        "X-Plex-Product": settings.app_name,
        "X-Plex-Version": __version__,
        "X-Plex-Client-Identifier": client_identifier(),
        "X-Plex-Platform": "Web",
        "X-Plex-Device": "MorpiceHub",
    }
    if token:
        headers["X-Plex-Token"] = token
    return headers


def _is_placeholder_item(item: dict) -> bool:
    if (item.get("editionTitle") or "").strip().lower() == "coming soon":
        return True
    part_files = [
        (p.get("file") or "").lower()
        for m in (item.get("Media") or [])
        for p in (m.get("Part") or [])
    ]
    return any(
        "-placeholders\\" in f or "movies-placeholders" in f or "shows-placeholders" in f
        for f in part_files
    )


def _safe_int(val: Any) -> int | None:
    if val is None or val == "":
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _parse_tracks_from_item(item: dict) -> dict[str, Any]:
    """Parse video, audio, and subtitle stream details from a Plex metadata item."""
    video: dict[str, Any] | None = None
    audio: list[dict[str, Any]] = []
    subtitles: list[dict[str, Any]] = []

    media_list = item.get("Media") or []
    primary_media = media_list[0] if media_list and isinstance(media_list[0], dict) else None
    if primary_media:
        video_stream: dict[str, Any] | None = None
        for part in primary_media.get("Part") or []:
            if not isinstance(part, dict):
                continue
            for stream in part.get("Stream") or []:
                if not isinstance(stream, dict):
                    continue
                stype = _safe_int(stream.get("streamType"))
                if stype == 1 and video_stream is None:
                    video_stream = stream
                elif stype == 2:
                    audio.append(
                        {
                            "language": stream.get("language") or stream.get("languageTag") or "Unknown",
                            "language_code": stream.get("languageCode") or stream.get("languageTag"),
                            "codec": stream.get("codec"),
                            "channels": _safe_int(stream.get("channels")),
                            "title": stream.get("title") or stream.get("displayTitle"),
                            "selected": bool(stream.get("selected")),
                        }
                    )
                elif stype == 3:
                    external = (
                        bool(stream.get("external"))
                        if "external" in stream
                        else bool(stream.get("key"))
                    )
                    subtitles.append(
                        {
                            "language": stream.get("language") or stream.get("languageTag") or "Unknown",
                            "language_code": stream.get("languageCode") or stream.get("languageTag"),
                            "codec": stream.get("codec"),
                            "forced": bool(stream.get("forced")),
                            "external": external,
                            "title": stream.get("title") or stream.get("displayTitle"),
                            "selected": bool(stream.get("selected")),
                        }
                    )

        vs = video_stream or {}
        color_trc = vs.get("colorTrc")
        dovi = bool(vs.get("DOVIPresent"))
        hdr = dovi or str(color_trc or "").strip().lower() in {"smpte2084", "arib-std-b67"}
        height = _safe_int(vs.get("height") or primary_media.get("height"))
        resolution = primary_media.get("videoResolution") or (f"{height}p" if height else None)
        video = {
            "codec": vs.get("codec") or primary_media.get("videoCodec"),
            "resolution": resolution,
            "bitrate": _safe_int(vs.get("bitrate") or primary_media.get("bitrate")),
            "color_trc": color_trc,
            "dovi": dovi,
            "hdr": hdr,
        }

    return {"video": video, "audio": audio, "subtitles": subtitles}


def _extract_server_log_tail(
    blob: bytes,
    max_bytes: int,
    service_name: str = "plex",
) -> str:
    """Decompress and return the UTF-8 tail of `Plex Media Server.log`."""
    if not blob:
        raise IntegrationError(service_name, "log archive was empty")

    try:
        archive = zipfile.ZipFile(io.BytesIO(blob))
    except zipfile.BadZipFile as exc:
        # Some setups return the log as plain text rather than an archive.
        text = blob.decode("utf-8", "replace")
        if "Plex Media Server" in text or " - " in text:
            return text[-max_bytes:]
        raise IntegrationError(service_name, "log archive was not readable") from exc

    with archive:
        names = archive.namelist()
        wanted = next(
            (n for n in names if n.endswith("Plex Media Server.log")),
            None,
        )
        if wanted is None:
            raise IntegrationError(service_name, "main log file not present in archive")

        # Guard against a decompression bomb before reading anything.
        info = archive.getinfo(wanted)
        with archive.open(info) as handle:
            if info.file_size > max_bytes:
                handle.seek(info.file_size - max_bytes)
            data = handle.read(max_bytes)
    return data.decode("utf-8", "replace")


class PlexClient(ServiceClient):
    name = "plex"

    def __init__(self) -> None:
        super().__init__(settings.plex_url)
        self.token = settings.plex_token

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.token)

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if self.token:
            headers["X-Plex-Token"] = self.token
        return headers

    async def healthcheck(self) -> Any:
        # Unlike /identity, the root endpoint requires X-Plex-Token, so a pass
        # also proves the configured token is valid.
        return await self.get("/")

    @async_ttl_cache(ttl=TTL_QUERY)
    async def search(self, query: str, limit: int = 8) -> list[dict]:
        """Search the local libraries. Returns normalised, minimal results."""
        payload = await self.get(
            "/search", params={"query": query, "limit": limit}
        )
        container = (payload or {}).get("MediaContainer") or {}
        items = container.get("Metadata") or []

        results = []
        for item in items:
            media_type = item.get("type")
            if media_type not in {"movie", "show"}:
                continue
            if _is_placeholder_item(item):
                continue
            results.append(
                {
                    "title": item.get("title"),
                    "year": item.get("year"),
                    "media_type": media_type,
                    "rating_key": item.get("ratingKey"),
                    "summary": (item.get("summary") or "")[:400],
                    "added_at": item.get("addedAt"),
                }
            )
        return results

    # The diagnostics archive is large and slow to build server-side, so it is
    # cached hard. A stuttering stream does not change its story in 90 seconds.
    @async_ttl_cache(ttl=90)
    async def get_server_log(self, max_bytes: int = 4_000_000) -> str:
        """Fetch `Plex Media Server.log` out of the diagnostics ZIP.

        Returns only the tail: the archive holds rotated history nobody needs,
        and the answer to "why is this stuttering right now" is always at the
        end of the current file.
        """
        base = self._require()
        try:
            response = await self._send(
                "GET",
                f"{base}/diagnostics/logs",
                headers=self._headers(),
                timeout=DIAGNOSTICS_LOG_TIMEOUT,
                connect_only_retries=True,
                record_read_timeout_failure=False,
            )
        except IntegrationError:
            raise
        except Exception as exc:  # transport errors vary by client
            raise IntegrationError(
                self.name,
                format_transport_error(exc, prefix="log download failed"),
            ) from exc

        if response.status_code >= 400:
            raise IntegrationError(
                self.name,
                f"HTTP {response.status_code} downloading logs",
                status_code=response.status_code,
            )

        blob = response.content
        if not blob:
            raise IntegrationError(self.name, "log archive was empty")

        return await asyncio.to_thread(_extract_server_log_tail, blob, max_bytes, self.name)

    @async_ttl_cache(ttl=TTL_METADATA)
    async def show_leaves(self, show_key: str) -> list[dict]:
        """All episode leaf metadata entries for a show (cached 5 min)."""
        payload = await self.get(f"/library/metadata/{show_key}/allLeaves")
        return list(((payload or {}).get("MediaContainer") or {}).get("Metadata") or [])

    async def episode_keys(self, show_key: str, season: int, episodes: list[int]) -> list[str]:
        """Rating keys of specific episodes of a show in the local library."""
        leaves = await self.show_leaves(show_key)
        wanted = set(episodes)
        return [
            str(leaf["ratingKey"])
            for leaf in leaves
            if leaf.get("parentIndex") == season
            and leaf.get("index") in wanted
            and leaf.get("ratingKey")
        ]

    async def refresh_item(self, rating_key: str) -> None:
        """Re-read one item's local assets, so a new sidecar subtitle shows up.

        A full library scan would find it too, but on a large library over SMB
        that is minutes of I/O to pick up one small file. File-change detection
        is no help either: it does not fire for network shares.
        """
        await self.put(f"/library/metadata/{rating_key}/refresh")

    async def get_machine_identifier(self) -> str | None:
        try:
            payload = await self.get("/identity")
            return ((payload or {}).get("MediaContainer") or {}).get("machineIdentifier")
        except Exception as exc:  # noqa: BLE001
            log_integration_failure(
                log,
                "Could not read Plex machine identifier",
                exc,
                service=self.name,
            )
            return None

    def build_plex_web_url(self, rating_key: str | None) -> str | None:
        if not rating_key or not settings.plex_machine_id:
            return None
        return (
            f"https://app.plex.tv/desktop/#!/server/{settings.plex_machine_id}"
            f"/details?key=%2Flibrary%2Fmetadata%2F{rating_key}"
        )

    @staticmethod
    def _normalize_metadata_item(item: dict[str, Any], fallback_rating_key: str = "") -> dict[str, Any]:
        result: dict[str, Any] = {
            "rating_key": str(item.get("ratingKey") or fallback_rating_key),
            "title": item.get("title"),
            "year": item.get("year"),
            "media_type": "movie" if item.get("type") == "movie" else "show",
            "thumb": item.get("thumb"),
            "guid": item.get("guid"),
            "summary": (item.get("summary") or "")[:400],
        }
        if item.get("Media"):
            result["tracks"] = _parse_tracks_from_item(item)
        return result

    async def _fetch_metadata_item(self, rating_key: str) -> dict[str, Any] | None:
        """Fetch the raw Plex Metadata[0] entry for a single ratingKey."""
        if not self.configured or not rating_key:
            return None
        try:
            payload = await self.get(f"/library/metadata/{rating_key}")
        except IntegrationError as exc:
            if (
                not isinstance(exc, (CircuitBreakerOpenError, ServiceMaintenanceError))
                and exc.status_code == 404
            ):
                return None
            raise
        meta_list = ((payload or {}).get("MediaContainer") or {}).get("Metadata") or []
        if not meta_list:
            return None
        return meta_list[0]

    @async_ttl_cache(ttl=TTL_METADATA, maxsize=2048, cache_none=False)
    async def get_metadata(self, rating_key: str) -> dict | None:
        """Fetch library item metadata by ratingKey (cached 5 min)."""
        item = await self._fetch_metadata_item(rating_key)
        if item is None:
            return None
        return self._normalize_metadata_item(item, rating_key)

    async def get_metadata_batch(
        self,
        rating_keys: Iterable[str],
        chunk_size: int = 50,
    ) -> dict[str, dict[str, Any]]:
        """Fetch metadata for multiple ratingKeys in bounded comma-separated chunks."""
        if not self.configured:
            return {}

        unique_keys: list[str] = []
        seen: set[str] = set()
        for raw_key in rating_keys:
            key = str(raw_key or "").strip()
            if key and key not in seen:
                seen.add(key)
                unique_keys.append(key)
        if not unique_keys:
            return {}

        if is_service_in_maintenance(self.name):
            raise ServiceMaintenanceError(self.name)

        cache_get = getattr(self.get_metadata, "cache_get", None)
        cache_set = getattr(self.get_metadata, "cache_set", None)

        resolved: dict[str, dict[str, Any]] = {}
        missing: list[str] = []
        for key in unique_keys:
            cached = cache_get(self, key) if callable(cache_get) else None
            if isinstance(cached, dict):
                resolved[key] = cached
            else:
                missing.append(key)

        if not missing:
            return resolved

        if self.breaker.is_open:
            raise self._breaker_open_error(self.breaker.retry_after())

        bounded_chunk_size = max(1, min(int(chunk_size), 50))
        chunks = [
            missing[i : i + bounded_chunk_size]
            for i in range(0, len(missing), bounded_chunk_size)
        ]
        abort_event = asyncio.Event()

        with scoped_request_deadline(PLEX_METADATA_BATCH_DEADLINE_SECONDS) as deadline:
            async def _fetch_chunk(chunk: list[str]) -> dict[str, dict[str, Any]]:
                try:
                    payload = await self.get(f"/library/metadata/{','.join(chunk)}")
                except (CircuitBreakerOpenError, ServiceMaintenanceError):
                    raise
                except Exception as chunk_err:  # noqa: BLE001
                    if len(chunk) == 1:
                        if isinstance(chunk_err, IntegrationError) and chunk_err.status_code == 404:
                            return {}
                        raise

                    if not (
                        isinstance(chunk_err, IntegrationError)
                        and chunk_err.status_code in _METADATA_BATCH_FALLBACK_STATUS_CODES
                    ):
                        raise

                    log.debug(
                        "Plex metadata batch chunk (%d keys) returned HTTP %s; falling back per key",
                        len(chunk),
                        chunk_err.status_code,
                    )
                    fallback_outcome = await run_bounded_batch(
                        chunk,
                        self.get_metadata,
                        concurrency=4,
                        abort_event=abort_event,
                        deadline=deadline,
                    )
                    if fallback_outcome.aborted and fallback_outcome.aborted_by is not None:
                        raise fallback_outcome.aborted_by

                    fallback_results: dict[str, dict[str, Any]] = {}
                    for item_outcome in fallback_outcome.items:
                        if item_outcome.ok and isinstance(item_outcome.value, dict):
                            fallback_results[item_outcome.item] = item_outcome.value

                    if not fallback_outcome.succeeded:
                        first_integration_error = next(
                            (
                                item_outcome.error
                                for item_outcome in fallback_outcome.errors
                                if isinstance(item_outcome.error, IntegrationError)
                            ),
                            None,
                        )
                        if first_integration_error is not None:
                            raise first_integration_error
                        if fallback_outcome.skipped_count > 0:
                            raise IntegrationError(
                                self.name,
                                "request timed out: metadata batch deadline exceeded",
                            ) from chunk_err
                        raise chunk_err

                    return fallback_results

                meta_list = ((payload or {}).get("MediaContainer") or {}).get("Metadata") or []
                chunk_results: dict[str, dict[str, Any]] = {}
                for item in meta_list:
                    if not isinstance(item, dict):
                        continue
                    rk = str(item.get("ratingKey") or "").strip()
                    if not rk:
                        continue
                    normalized = self._normalize_metadata_item(item, rk)
                    chunk_results[rk] = normalized
                    if callable(cache_set):
                        cache_set(normalized, self, rk)
                return chunk_results

            outcome = await run_bounded_batch(
                chunks,
                _fetch_chunk,
                concurrency=4,
                abort_event=abort_event,
                deadline=deadline,
            )

        if outcome.aborted and outcome.aborted_by is not None:
            raise outcome.aborted_by

        for chunk_outcome in outcome.items:
            if chunk_outcome.ok and isinstance(chunk_outcome.value, dict):
                resolved.update(chunk_outcome.value)

        if not resolved and not outcome.succeeded:
            first_integration_error = next(
                (
                    chunk_outcome.error
                    for chunk_outcome in outcome.errors
                    if isinstance(chunk_outcome.error, IntegrationError)
                ),
                None,
            )
            if first_integration_error is not None:
                raise first_integration_error
            if outcome.skipped_count > 0:
                raise IntegrationError(
                    self.name,
                    "request timed out: metadata batch deadline exceeded",
                )

        return resolved

    async def get_media_tracks(self, rating_key: str) -> dict[str, Any] | None:
        """Fetch video, audio, and subtitle track info for a Plex ratingKey."""
        item = await self._fetch_metadata_item(rating_key)
        if item is None:
            return None
        tracks = _parse_tracks_from_item(item)
        return {
            "rating_key": str(item.get("ratingKey") or rating_key),
            "title": item.get("title"),
            "year": item.get("year"),
            "media_type": item.get("type"),
            **tracks,
        }

    @async_ttl_cache(ttl=TTL_QUERY)
    async def get_recently_added(self, limit: int = 12) -> list[dict[str, Any]]:
        """Fetch recently added items from Plex (cached 30s)."""
        if not self.configured:
            return []
        safe_limit = max(1, min(int(limit), 50))
        payload = await self.get(
            "/library/recentlyAdded",
            params={"X-Plex-Container-Start": 0, "X-Plex-Container-Size": safe_limit},
        )
        items = ((payload or {}).get("MediaContainer") or {}).get("Metadata") or []
        results: list[dict[str, Any]] = []
        for item in items:
            if not isinstance(item, dict) or _is_placeholder_item(item):
                continue
            item_type = str(item.get("type") or "")
            if item_type not in {"movie", "show", "season", "episode"}:
                continue
            rk = str(item.get("ratingKey") or "")
            display_title = item.get("title") or ""
            entry: dict[str, Any] = {
                "rating_key": rk,
                "media_type": "movie" if item_type == "movie" else "show",
                "type": item_type,
                "year": item.get("year") or item.get("parentYear"),
                "added_at": item.get("addedAt"),
                "thumb": item.get("grandparentThumb") or item.get("parentThumb") or item.get("thumb"),
                "summary": (item.get("summary") or "")[:300],
                "plex_url": self.build_plex_web_url(rk),
            }
            if item_type == "episode" and item.get("grandparentTitle"):
                show_title = str(item["grandparentTitle"])
                s_num = _safe_int(item.get("parentIndex"))
                e_num = _safe_int(item.get("index"))
                if s_num is not None and e_num is not None:
                    display_title = f"{show_title} — S{s_num:02d}E{e_num:02d}"
                else:
                    display_title = show_title
                entry["show_title"] = show_title
                entry["season"] = s_num
                entry["episode"] = e_num
                entry["episode_title"] = item.get("title")
            elif item_type == "season" and item.get("parentTitle"):
                parent_title = str(item["parentTitle"])
                s_num = _safe_int(item.get("index"))
                display_title = (
                    f"{parent_title} — Season {s_num}" if s_num is not None else parent_title
                )
                entry["show_title"] = parent_title
                entry["season"] = s_num

            entry["title"] = display_title
            results.append(entry)
            if len(results) >= safe_limit:
                break
        return results

    async def get_remote_session_count(self) -> int:
        """Count active remote (WAN / non-local) Plex sessions via /status/sessions."""
        if not self.configured:
            return 0
        payload = await self.get("/status/sessions")
        items = ((payload or {}).get("MediaContainer") or {}).get("Metadata") or []
        remote = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            player = item.get("Player") or {}
            state = str(player.get("state") or "").strip().lower()
            if state == "stopped":
                continue
            session_info = item.get("Session") or {}
            loc = str(session_info.get("location") or "").strip().lower()
            is_local = player.get("local")
            if loc == "wan" or (is_local is False or str(is_local).lower() == "false"):
                remote += 1
        return remote


plex = PlexClient()
