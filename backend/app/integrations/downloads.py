"""Per-user download privacy, release title cleaning, and telemetry filtering.

Ensures users only see downloads they personally requested (via Pulsarr tags in
Radarr/Sonarr) and sanitizes raw torrent release names into proper media titles.

The view is assembled from the *arr queue rather than from qBittorrent, because
the interesting failures are invisible from the torrent side: a release that
finished downloading and was then rejected by Radarr ("not enough free space")
is a healthy, seeding torrent as far as qBittorrent is concerned. Iterating the
queue and attaching the torrent to it — instead of the other way round — is what
lets those items surface at all. See `download_health` for the classification.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Iterable
from typing import Any

from app.async_utils import empty_dict, empty_list
from app.integrations.arr import queue_status, radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    format_service_unavailable_reason,
    is_service_in_maintenance,
    log_integration_failure,
)
from app.integrations.download_health import (
    diagnose,
    queue_record_identity,
    select_worst_arr_record,
)
from app.integrations.qbittorrent import (
    ACTIVE_DOWNLOAD_STATES,
    format_eta,
    format_size,
    format_speed,
    qbittorrent,
)
from app.models import Role, User

log = logging.getLogger(__name__)


_TV_RELEASE_RE = re.compile(
    r"^(.*?)[. _-]+[Ss](\d{1,2})[Ee](\d{1,2})(?:[. _-]+.*)?$",
    re.IGNORECASE,
)
_MOVIE_RELEASE_RE = re.compile(
    r"^(.*?)[. _-]+((?:19|20)\d{2})(?:[. _-]+.*)?$",
    re.IGNORECASE,
)
_RELEASE_TAGS_RE = re.compile(
    r"[. _-]+(?:1080p|720p|2160p|480p|4k|uhd|web-?dl|webrip|bluray|bdrip|brrip|hdtv|"
    r"x264|x265|hevc|avc|h\.?264|h\.?265|ddp5\.?1|aac|ac3|dts|atmos|truehd|"
    r"remux|repack|proper|internal|extended|unrated|directors\.cut).*",
    re.IGNORECASE,
)
_RELEASE_GROUP_RE = re.compile(r"-[A-Za-z0-9_]+$")
_NORM_KEY_RE = re.compile(r"[^\w]+")
_ARR_TIMESPAN_RE = re.compile(r"^(?:(\d+)\.)?(\d{1,2}):([0-5]\d):([0-5]\d)(?:\.\d+)?$")


def parse_arr_timeleft(raw: Any) -> int | None:
    """Parse a Radarr/Sonarr .NET TimeSpan string ([days.]HH:MM:SS[.fraction]) into positive seconds."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    match = _ARR_TIMESPAN_RE.match(text)
    if not match:
        return None
    days_str, hours_str, minutes_str, seconds_str = match.groups()
    days = int(days_str) if days_str is not None else 0
    hours = int(hours_str)
    minutes = int(minutes_str)
    seconds = int(seconds_str)
    if hours >= 24 or minutes >= 60 or seconds >= 60:
        return None
    total_seconds = days * 86_400 + hours * 3_600 + minutes * 60 + seconds
    return total_seconds if total_seconds > 0 else None


def clean_torrent_name(raw_name: str) -> str:
    """Transform a raw torrent release name into a clean, human-friendly title.

    Examples:
        "Dune.Part.Two.2024.1080p.WEBRip.x264-GROUP" -> "Dune Part Two (2024)"
        "Severance.S02E01.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX" -> "Severance - S02E01"
        "The.Matrix.1999.2160p.UHD.BluRay.x265-FLUX" -> "The Matrix (1999)"
    """
    if not raw_name:
        return "Unknown"

    name = raw_name.strip()

    # 1. Match TV Show pattern: Name.S01E02... or Name S01E02...
    tv_match = _TV_RELEASE_RE.match(name)
    if tv_match:
        show_title = tv_match.group(1).replace(".", " ").replace("_", " ").strip()
        season = int(tv_match.group(2))
        episode = int(tv_match.group(3))
        return f"{show_title} - S{season:02d}E{episode:02d}"

    # 2. Match Movie pattern with 4-digit Year: Name.2024.1080p...
    movie_match = _MOVIE_RELEASE_RE.match(name)
    if movie_match:
        movie_title = movie_match.group(1).replace(".", " ").replace("_", " ").strip()
        year = movie_match.group(2)
        # Avoid double year like "2024 (2024)"
        if movie_title.endswith(year):
            movie_title = movie_title[:-len(year)].strip()
        return f"{movie_title} ({year})" if movie_title else f"Movie ({year})"

    # 3. Fallback: Strip release scene tags, resolutions, codecs, audio, groups
    cleaned = _RELEASE_TAGS_RE.sub("", name)
    # Strip release group at end: "-GROUP"
    cleaned = _RELEASE_GROUP_RE.sub("", cleaned)
    cleaned = cleaned.replace(".", " ").replace("_", " ").strip()
    return cleaned or name


def clean_media_title(
    title: str,
    year: int | None = None,
    season: int | None = None,
    episode: int | None = None,
) -> str:
    """Format an official title with year or season/episode."""
    clean = (title or "").strip()
    if season is not None and episode is not None:
        return f"{clean} - S{season:02d}E{episode:02d}"
    if year:
        if f"({year})" not in clean and not clean.endswith(str(year)):
            return f"{clean} ({year})"
    return clean


def is_arr_record_downloading(record: dict) -> bool:
    """Check if a Radarr or Sonarr queue record is actively downloading.

    Returns False for completed, imported, failed, queued, paused, or non-downloading items.
    """
    if not record:
        return False
    status = str(record.get("status") or "").strip().lower()
    tracked_state = str(record.get("trackedDownloadState") or "").strip().lower()

    # Reject items that are already completed, imported, delayed, queued, paused, or errored out
    if status in {
        "completed",
        "downloaded",
        "failed",
        "error",
        "imported",
        "importing",
        "importpending",
        "delay",
        "queued",
        "paused",
    }:
        return False
    if tracked_state in {"failed", "importpending", "imported", "importing", "queued"}:
        return False

    # Accept standard active downloading states
    if status in {"downloading", "warning"}:
        return True
    if tracked_state == "downloading":
        return True

    # If neither status nor tracked state was specified (e.g. minimal test mock),
    # treat presence in the active queue as downloading
    if not status and not tracked_state:
        return True

    return False


def is_arr_record_queued_or_paused(record: dict) -> bool:
    """Check if a Radarr or Sonarr queue record is queued or paused (excluding delayed/terminal)."""
    if not record:
        return False
    status = str(record.get("status") or "").strip().lower()
    tracked_state = str(record.get("trackedDownloadState") or "").strip().lower()

    if status in {
        "completed",
        "downloaded",
        "failed",
        "error",
        "imported",
        "importing",
        "importpending",
        "delay",
    }:
        return False
    if tracked_state in {"failed", "importpending", "imported", "importing"}:
        return False

    return status in {"queued", "paused"} or tracked_state == "queued"


def is_arr_record_importing(record: dict) -> bool:
    """Check if a Radarr or Sonarr queue record is actively importing or waiting to import."""
    if not record:
        return False
    status = str(record.get("status") or "").strip().lower()
    tracked_state = str(record.get("trackedDownloadState") or "").strip().lower()
    tracked_status = str(record.get("trackedDownloadStatus") or "").strip().lower()
    if tracked_status in {"warning", "error"} or status in {"failed", "error"}:
        return False
    return status in {"importing", "importpending"} or tracked_state in {"importing", "importpending"}


_is_arr_record_importing = is_arr_record_importing


async def user_can_see_media_download(
    user: User,
    media_type: str | None,
    item_tags: Iterable[int] | None,
    *,
    radarr_user_tags: set[int] | None = None,
    sonarr_user_tags: set[int] | None = None,
) -> bool:
    """Verify if the caller is permitted to see download status for a media item.

    - Admins see all items.
    - Regular users can only see items that carry their 'pulsarr-<username>' tag.
    - If neither Radarr nor Sonarr is configured, allow (fallback for isolated test/dev envs).
    """
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    if is_admin:
        return True

    if not radarr.configured and not sonarr.configured:
        return True

    username = (getattr(user, "username", "") or "").strip().lower()
    if not username:
        return False

    if not item_tags:
        return False
    tags = item_tags if isinstance(item_tags, (set, frozenset)) else set(item_tags)
    if not tags:
        return False

    if media_type in {"movie", None} and radarr.configured:
        user_tags = (
            radarr_user_tags
            if radarr_user_tags is not None
            else await radarr.get_user_tag_ids(username)
        )
        if user_tags & tags:
            return True

    if media_type in {"show", None} and sonarr.configured:
        user_tags = (
            sonarr_user_tags
            if sonarr_user_tags is not None
            else await sonarr.get_user_tag_ids(username)
        )
        if user_tags & tags:
            return True

    return False


# ---------------------------------------------------------------------------
# Telemetry assembly
# ---------------------------------------------------------------------------


def _is_active_download(torrent: dict) -> bool:
    """Whether a parsed torrent counts as an in-progress download.

    Mirrors the filter `qbittorrent.get_download_telemetry` applies, so the
    queue-first path here classifies items the same way the client-first path
    always did.
    """
    return bool(
        torrent.get("raw_state") in ACTIVE_DOWNLOAD_STATES
        or (
            float(torrent.get("progress") or 0) < 100.0
            and torrent.get("state") not in {"completed", "seeding"}
        )
    )


def _norm_key(text: str) -> str:
    return _NORM_KEY_RE.sub(" ", (text or "").lower()).strip()


#: Release-name noise that carries no identity. Stripping it before comparing
#: stops two unrelated 1080p WEB-DL releases from looking similar.
_NOISE_TOKENS = frozenset(
    """
    1080p 720p 2160p 480p 4k uhd web webrip webdl dl bluray bdrip brrip hdtv
    x264 x265 hevc avc h264 h265 ddp5 ddp aac ac3 dts atmos truehd remux
    repack proper internal extended unrated directors cut multi dual
    """.split()
)

#: Below this, two titles are not the same download. Measured against the
#: LARGER token set on purpose: "Dune" is a subset of "Dune Part Two", so a
#: subset test would happily bind a record to the wrong torrent.
_TITLE_MATCH_THRESHOLD = 0.6


def _title_tokens_for_match(text: str) -> tuple[frozenset[str], int | None]:
    """Split a title into comparable word tokens plus its year, if any.

    The year is held out of the token set rather than scored with it: a queue
    record usually carries the bare title ("Dune") while the torrent carries
    the release year ("Dune.1984.1080p..."), and counting the year as a missing
    token was enough to push a correct pair below the threshold. Held aside, it
    becomes a veto instead — which also stops a remake binding to the original.
    """
    tokens: set[str] = set()
    year: int | None = None
    for token in _norm_key(clean_torrent_name(text)).split():
        if not token or token in _NOISE_TOKENS:
            continue
        if len(token) == 4 and token.isdigit() and 1900 <= int(token) <= 2099:
            year = year or int(token)
            continue
        tokens.add(token)
    return frozenset(tokens), year


class _TorrentIndex:
    """Look up the torrent behind an *arr queue record.

    Built once per call. The previous implementation fell back to scanning
    every torrent for every queue record and accepting any pair where either
    raw name contained the other — quadratic on a seeding library of a few
    thousand, on an endpoint every open chat screen polls every 12 seconds,
    and loose enough that a record for "Dune" bound itself to a torrent for
    "Dune Part Two" and reported that download's progress, ETA and stuck
    verdict under the wrong request.
    """

    def __init__(self, torrents: list[dict]) -> None:
        self._by_hash: dict[str, dict] = {}
        self._by_title: dict[str, dict] = {}
        self._named_torrents: list[tuple[str, dict]] = []
        self._by_token: dict[str, list[tuple[frozenset[str], int | None, dict]]] | None = None

        for torrent in torrents:
            if hash_value := torrent.get("hash"):
                self._by_hash[str(hash_value).lower()] = torrent
            name = torrent.get("name")
            if not name:
                continue
            name_str = str(name)
            self._by_title[name_str.strip().lower()] = torrent
            self._named_torrents.append((name_str, torrent))

    def _ensure_token_index(self) -> dict[str, list[tuple[frozenset[str], int | None, dict]]]:
        if self._by_token is None:
            by_token: dict[str, list[tuple[frozenset[str], int | None, dict]]] = {}
            for name_str, torrent in self._named_torrents:
                tokens, year = _title_tokens_for_match(name_str)
                if not tokens:
                    continue
                for token in tokens:
                    by_token.setdefault(token, []).append((tokens, year, torrent))
            self._by_token = by_token
        return self._by_token

    def match(self, record: dict) -> dict | None:
        download_id = str(record.get("downloadId") or "").strip().lower()
        if download_id and download_id in self._by_hash:
            return self._by_hash[download_id]

        raw_title = str(record.get("title") or "").strip()
        if not raw_title:
            return None
        if exact := self._by_title.get(raw_title.lower()):
            return exact

        wanted, wanted_year = _title_tokens_for_match(raw_title)
        if not wanted:
            return None

        by_token = self._ensure_token_index()

        # Only torrents sharing at least one meaningful token are scored, so
        # this touches a handful of candidates rather than the whole client.
        best: dict | None = None
        best_score = 0.0
        seen: set[int] = set()
        for token in wanted:
            for tokens, year, torrent in by_token.get(token, ()):
                key = id(torrent)
                if key in seen:
                    continue
                seen.add(key)
                # Both sides naming a year, and disagreeing, means a different
                # cut or a remake — never the same download.
                if wanted_year and year and abs(wanted_year - year) > 1:
                    continue
                score = len(wanted & tokens) / max(len(wanted), len(tokens))
                if score > best_score:
                    best_score, best = score, torrent

        return best if best_score >= _TITLE_MATCH_THRESHOLD else None


def _blank_health_fields(item: dict[str, Any]) -> dict[str, Any]:
    item.setdefault("stuck", False)
    item.setdefault("stuck_reason", None)
    item.setdefault("stuck_message", None)
    item.setdefault("stuck_for_seconds", None)
    item.setdefault("needs_owner", False)
    return item


def _apply_health(item: dict[str, Any], health: dict | None, *, is_admin: bool) -> dict[str, Any]:
    """Attach the stuck verdict to an item.

    The raw upstream message is admin-only: it routinely contains absolute
    server paths, and it is operator language a normal user cannot act on.
    """
    if not health:
        return _blank_health_fields(item)

    item["stuck"] = True
    item["stuck_reason"] = health["reason"]
    item["stuck_message"] = health["message"]
    item["stuck_for_seconds"] = health["stuck_for_seconds"]
    item["needs_owner"] = health["needs_owner"]
    if is_admin and health.get("detail"):
        item["stuck_detail"] = health["detail"]
    return item


def _item_from_record(record: dict) -> dict[str, Any]:
    """Build a download-shaped item for a queue record with no live torrent.

    Happens when the torrent was removed or never registered but the *arr queue
    still holds the item — which is exactly the case for most import failures.
    """
    size = int(float(record.get("size") or 0))
    left = int(float(record.get("sizeleft") or 0))
    downloaded = max(0, size - left)
    progress = (
        round(max(0.0, min(100.0, downloaded / size * 100.0)), 1)
        if size > 0
        else 0.0
    )

    eta_seconds = parse_arr_timeleft(record.get("timeleft"))

    return {
        "hash": str(record.get("downloadId") or "").strip().lower(),
        "name": str(record.get("title") or "Unknown"),
        "progress": progress,
        "download_speed": 0,
        "download_speed_human": format_speed(0),
        "has_live_speed": False,
        "upload_speed": 0,
        "upload_speed_human": format_speed(0),
        "eta": eta_seconds,
        "eta_human": format_eta(eta_seconds),
        "state": queue_status(record),
        "raw_state": str(record.get("status") or ""),
        "size": size,
        "size_human": format_size(size),
        "downloaded": downloaded,
        "downloaded_human": format_size(downloaded),
        "seeds": 0,
        "peers": 0,
    }


def _group_title(records: list[dict], media_type: str, fallback: str) -> str:
    """Human title for a group of queue records that share one torrent.

    A season pack arrives as one queue record per episode; naming the group
    after the first of them ("Severance - S02E01") would misdescribe a download
    that actually contains eight episodes.
    """
    first = records[0]

    if media_type == "movie":
        movie = first.get("movie") or {}
        title = movie.get("title")
        return clean_media_title(title, year=movie.get("year")) if title else fallback

    series = first.get("series") or {}
    series_title = series.get("title")
    if not series_title:
        return fallback

    episodes = [r.get("episode") or {} for r in records]
    seasons = {e.get("seasonNumber") for e in episodes if e.get("seasonNumber") is not None}

    if len(records) == 1:
        episode = episodes[0]
        return clean_media_title(
            series_title,
            year=series.get("year"),
            season=episode.get("seasonNumber"),
            episode=episode.get("episodeNumber"),
        )

    if len(seasons) == 1:
        season = seasons.pop()
        return f"{series_title} - S{int(season):02d} ({len(records)} episodes)"
    return f"{series_title} ({len(records)} episodes)"


def _record_tags(record: dict, media_type: str) -> set[int]:
    entity = record.get("movie" if media_type == "movie" else "series") or {}
    return set(entity.get("tags") or [])


def _sort_key(item: dict) -> tuple:
    """Problems first, then live downloads, then the furthest along."""
    return (
        1 if item.get("needs_owner") else 0,
        1 if item.get("stuck") else 0,
        1 if item.get("state") == "downloading" else 0,
        float(item.get("progress") or 0),
        int(item.get("download_speed") or 0),
    )


def _telemetry(
    downloads: list[dict],
    *,
    available: bool = True,
    reason: str | None = None,
    connection_status: str = "unknown",
    total_download_speed: int | None = None,
    total_upload_speed: int | None = None,
) -> dict[str, Any]:
    total_dl = (
        total_download_speed
        if total_download_speed is not None
        else sum(int(d.get("download_speed") or 0) for d in downloads)
    )
    total_up = (
        total_upload_speed
        if total_upload_speed is not None
        else sum(int(d.get("upload_speed") or 0) for d in downloads)
    )
    payload: dict[str, Any] = {
        "available": available,
        "active_count": len(downloads),
        "stuck_count": sum(1 for d in downloads if d.get("stuck")),
        "needs_owner_count": sum(1 for d in downloads if d.get("needs_owner")),
        "total_download_speed": total_dl,
        "total_download_speed_human": format_speed(total_dl),
        "total_upload_speed": total_up,
        "total_upload_speed_human": format_speed(total_up),
        "connection_status": connection_status,
        "downloads": downloads,
    }
    if reason:
        payload["reason"] = reason
    return payload


def _merge_torrents_by_hash(*batches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge torrent summary lists into a fresh list, deduplicated by lowercased hash."""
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


def download_monitoring_configured() -> bool:
    """Return True when any download telemetry source is configured."""
    return bool(qbittorrent.configured or radarr.configured or sonarr.configured)


async def get_filtered_download_telemetry(
    user: User,
    *,
    include_tags: bool = False,
    include_queue_records: bool = False,
) -> dict[str, Any]:
    """Fetch download telemetry, filtered strictly to the caller's own requests.

    Includes both healthy in-progress downloads and stalled or failed ones, each
    carrying a `stuck_reason` the UI and the agent can explain. Torrents in
    qBittorrent that no *arr instance claims (the owner's unrelated personal
    downloads) are never included.
    """
    if not download_monitoring_configured():
        return _telemetry([], available=False, reason="Download monitoring is not configured")

    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (getattr(user, "username", "") or "").strip().lower()

    # --- No *arr to attribute torrents to: show the client's own view --------
    if not radarr.configured and not sonarr.configured:
        if not qbittorrent.configured:
            return _telemetry([], available=False, reason="Download monitoring is not configured")
        if is_service_in_maintenance("qbittorrent"):
            result = _telemetry([], available=False, reason="qBittorrent is in maintenance mode")
            result["maintenance"] = True
            if include_queue_records:
                result["_integration_errors"] = [ServiceMaintenanceError("qbittorrent")]
            return result

        try:
            telemetry = await qbittorrent.get_download_telemetry()
        except ServiceMaintenanceError as exc:
            result = _telemetry([], available=False, reason="qBittorrent is in maintenance mode")
            result["maintenance"] = True
            if include_queue_records:
                result["_integration_errors"] = [exc]
            return result
        visible = []
        for raw in telemetry.get("downloads", []):
            item = dict(raw)
            item["has_live_speed"] = True
            item["clean_title"] = clean_torrent_name(item["name"])
            item["title"] = item["name"]
            health = diagnose(identity=item.get("hash") or item["name"], torrent=item)
            visible.append(_apply_health(item, health, is_admin=is_admin))

        return _telemetry(
            visible,
            connection_status=telemetry.get("connection_status", "unknown"),
            total_download_speed=telemetry.get("total_download_speed", 0),
            total_upload_speed=telemetry.get("total_upload_speed", 0),
        )

    # --- Queues, per-user tags, and lightweight transfer status -------------
    # Fetch Radarr/Sonarr queues + user tags and qBittorrent transfer_info first.
    # Only fetch and index the full torrent list if the caller actually has
    # authorized queue records to match against.
    connection_status = "unknown"
    degraded_reasons: list[str] = []
    maintenance_reasons: list[str] = []
    degraded: dict[str, str] = {}
    circuit_breakers: dict[str, int] = {}
    integration_errors: list[IntegrationError] = []
    configured_services = 0
    failed_services = 0
    paused_services = 0

    async def _fetch_arr_unit(client: Any) -> tuple[list[dict], set[int]]:
        queue, tags = await asyncio.gather(
            client.get_queue(),
            client.get_user_tag_ids(username),
        )
        return list(queue or []), set(tags or set())

    async def _empty_arr_unit() -> tuple[list[dict], set[int]]:
        return [], set()

    qb_configured = qbittorrent.configured
    radarr_configured = radarr.configured
    sonarr_configured = sonarr.configured
    qb_paused = qb_configured and is_service_in_maintenance("qbittorrent")
    radarr_paused = radarr_configured and is_service_in_maintenance("radarr")
    sonarr_paused = sonarr_configured and is_service_in_maintenance("sonarr")
    if qb_configured:
        configured_services += 1
    if radarr_configured:
        configured_services += 1
    if sonarr_configured:
        configured_services += 1

    transfer_res, radarr_res, sonarr_res = await asyncio.gather(
        qbittorrent.get_transfer_info() if (qb_configured and not qb_paused) else empty_dict(),
        _fetch_arr_unit(radarr) if (radarr_configured and not radarr_paused) else _empty_arr_unit(),
        _fetch_arr_unit(sonarr) if (sonarr_configured and not sonarr_paused) else _empty_arr_unit(),
        return_exceptions=True,
    )

    if qb_configured:
        if qb_paused or isinstance(transfer_res, ServiceMaintenanceError):
            qb_paused = True
            maintenance_reasons.append("qBittorrent is in maintenance mode")
            paused_services += 1
            integration_errors.append(
                transfer_res
                if isinstance(transfer_res, ServiceMaintenanceError)
                else ServiceMaintenanceError("qbittorrent")
            )
        elif isinstance(transfer_res, IntegrationError):
            sanitized = log_integration_failure(
                log,
                "qBittorrent unavailable, falling back to *arr queues only",
                transfer_res,
            )
            degraded_reasons.append(format_service_unavailable_reason("qBittorrent", transfer_res))
            degraded["qbittorrent"] = sanitized
            if isinstance(transfer_res, CircuitBreakerOpenError):
                circuit_breakers["qbittorrent"] = max(0, int(transfer_res.retry_after))
            integration_errors.append(transfer_res)
            failed_services += 1
        elif isinstance(transfer_res, Exception):
            raise transfer_res
        else:
            connection_status = str(transfer_res.get("connection_status") or "unknown")

    radarr_queue: list[dict] = []
    radarr_user_tags: set[int] = set()
    if radarr_paused or isinstance(radarr_res, ServiceMaintenanceError):
        maintenance_reasons.append("Radarr is in maintenance mode")
        paused_services += 1
        integration_errors.append(
            radarr_res
            if isinstance(radarr_res, ServiceMaintenanceError)
            else ServiceMaintenanceError("radarr")
        )
    elif isinstance(radarr_res, IntegrationError):
        sanitized = log_integration_failure(
            log,
            "Radarr unavailable during download telemetry",
            radarr_res,
        )
        degraded_reasons.append(format_service_unavailable_reason("Radarr", radarr_res))
        degraded["radarr"] = sanitized
        if isinstance(radarr_res, CircuitBreakerOpenError):
            circuit_breakers["radarr"] = max(0, int(radarr_res.retry_after))
        integration_errors.append(radarr_res)
        failed_services += 1
    elif isinstance(radarr_res, Exception):
        raise radarr_res
    else:
        radarr_queue, radarr_user_tags = radarr_res

    sonarr_queue: list[dict] = []
    sonarr_user_tags: set[int] = set()
    if sonarr_paused or isinstance(sonarr_res, ServiceMaintenanceError):
        maintenance_reasons.append("Sonarr is in maintenance mode")
        paused_services += 1
        integration_errors.append(
            sonarr_res
            if isinstance(sonarr_res, ServiceMaintenanceError)
            else ServiceMaintenanceError("sonarr")
        )
    elif isinstance(sonarr_res, IntegrationError):
        sanitized = log_integration_failure(
            log,
            "Sonarr unavailable during download telemetry",
            sonarr_res,
        )
        degraded_reasons.append(format_service_unavailable_reason("Sonarr", sonarr_res))
        degraded["sonarr"] = sanitized
        if isinstance(sonarr_res, CircuitBreakerOpenError):
            circuit_breakers["sonarr"] = max(0, int(sonarr_res.retry_after))
        integration_errors.append(sonarr_res)
        failed_services += 1
    elif isinstance(sonarr_res, Exception):
        raise sonarr_res
    else:
        sonarr_queue, sonarr_user_tags = sonarr_res

    all_reasons = [*degraded_reasons, *maintenance_reasons]
    combined_reason = "; ".join(all_reasons) if all_reasons else None
    if configured_services > 0 and paused_services == configured_services:
        result = _telemetry(
            [],
            available=False,
            connection_status=connection_status,
            reason=combined_reason,
        )
        result["maintenance"] = True
        if include_queue_records and integration_errors:
            result["_integration_errors"] = integration_errors
        return result

    if configured_services > 0 and (failed_services + paused_services) == configured_services:
        result = _telemetry(
            [],
            available=False,
            connection_status=connection_status,
            reason=combined_reason,
        )
        result["degraded"] = degraded
        if circuit_breakers:
            result["circuit_breakers"] = circuit_breakers
        if include_queue_records and integration_errors:
            result["_integration_errors"] = integration_errors
        return result

    # --- Filter authorized queue records before touching qBittorrent torrents
    authorized_records: list[tuple[dict, str]] = []
    for records, media_type, user_tags in (
        (radarr_queue or [], "movie", radarr_user_tags),
        (sonarr_queue or [], "show", sonarr_user_tags),
    ):
        for record in records:
            if not isinstance(record, dict):
                continue
            if not is_admin and not (user_tags and (user_tags & _record_tags(record, media_type))):
                continue
            authorized_records.append((record, media_type))

    if not authorized_records:
        result = _telemetry([], connection_status=connection_status, reason=combined_reason)
        if degraded:
            result["degraded"] = degraded
        if circuit_breakers:
            result["circuit_breakers"] = circuit_breakers
        if include_queue_records and integration_errors:
            result["_integration_errors"] = integration_errors
        return result

    # --- Torrent client: best effort ----------------------------------------
    # A dead qBittorrent is precisely when things are stuck, so its absence
    # degrades the payload rather than emptying it — the *arr queue still knows
    # what is wrong.
    torrents: list[dict] = []
    if qb_configured and not qb_paused and "qbittorrent" not in degraded:
        requested_hashes: list[str] = []
        all_have_hash = True
        for record, _media_type in authorized_records:
            download_id = str(record.get("downloadId") or "").strip().lower()
            if download_id:
                requested_hashes.append(download_id)
            else:
                all_have_hash = False
        try:
            if all_have_hash and requested_hashes:
                torrents = await qbittorrent.get_torrents_summary(hashes=requested_hashes)
                requested_hash_set = set(requested_hashes)
                matched_hashes = {
                    h
                    for t in torrents
                    if isinstance(t, dict) and (h := str(t.get("hash") or "").strip().lower())
                }
                if not requested_hash_set.issubset(matched_hashes):
                    fallback_torrents = await qbittorrent.get_non_seeding_torrents_summary()
                    torrents = _merge_torrents_by_hash(torrents, fallback_torrents)
            else:
                torrents = await qbittorrent.get_all_torrents_summary()
        except ServiceMaintenanceError as exc:
            qb_paused = True
            maintenance_reasons.append("qBittorrent is in maintenance mode")
            paused_services += 1
            integration_errors.append(exc)
            all_reasons = [*degraded_reasons, *maintenance_reasons]
            combined_reason = "; ".join(all_reasons) if all_reasons else None
        except IntegrationError as exc:
            sanitized = log_integration_failure(
                log,
                "qBittorrent unavailable, falling back to *arr queues only",
                exc,
            )
            degraded_reasons.append(format_service_unavailable_reason("qBittorrent", exc))
            degraded["qbittorrent"] = sanitized
            if isinstance(exc, CircuitBreakerOpenError):
                circuit_breakers["qbittorrent"] = max(0, int(exc.retry_after))
            integration_errors.append(exc)
            failed_services += 1
            all_reasons = [*degraded_reasons, *maintenance_reasons]
            combined_reason = "; ".join(all_reasons) if all_reasons else None
            if configured_services > 0 and (failed_services + paused_services) == configured_services:
                result = _telemetry(
                    [],
                    available=False,
                    connection_status=connection_status,
                    reason=combined_reason,
                )
                result["degraded"] = degraded
                if circuit_breakers:
                    result["circuit_breakers"] = circuit_breakers
                if include_queue_records and integration_errors:
                    result["_integration_errors"] = integration_errors
                return result

    qb_unavailable = (not qb_configured) or qb_paused or ("qbittorrent" in degraded)
    torrent_index = _TorrentIndex(torrents)

    # --- Group the caller's queue records by the torrent behind them ---------
    groups: dict[str, dict[str, Any]] = {}

    for record, media_type in authorized_records:
        torrent = torrent_index.match(record)
        fallback_title = clean_torrent_name(str(record.get("title") or ""))
        key = queue_record_identity(
            record,
            media_type,
            torrent=torrent,
            fallback_title=fallback_title,
        )

        group = groups.setdefault(
            key,
            {
                "records": [],
                "torrent": torrent,
                "media_type": media_type,
                "fallback_title": fallback_title,
                "active": False,
                "tags": set(),
            },
        )
        group["records"].append(record)
        group["tags"].update(_record_tags(record, media_type))
        group["torrent"] = group["torrent"] or torrent
        if is_arr_record_importing(record):
            group["active"] = True
        elif (is_arr_record_downloading(record) or is_arr_record_queued_or_paused(record)) and (
            torrent is None
            or _is_active_download(torrent)
            or qb_unavailable
        ):
            group["active"] = True

    # --- One item per group, kept only if it is live or in trouble -----------
    visible: list[dict[str, Any]] = []

    for key, group in groups.items():
        records: list[dict] = group["records"]
        torrent: dict | None = group["torrent"]

        # Diagnose once per group, on the unhappiest record in it, so a single
        # failing episode of a season pack still speaks for the whole download.
        representative = select_worst_arr_record(records)
        health = diagnose(identity=key, torrent=torrent, arr_record=representative)

        if not health and not group["active"]:
            continue

        if torrent:
            item = dict(torrent)
            item["has_live_speed"] = True
        else:
            item = _item_from_record(representative)
        if is_arr_record_importing(representative) and (
            not torrent or not _is_active_download(torrent)
        ):
            item["state"] = "importing"
        media_type = group["media_type"]
        entity_key = "movie" if media_type == "movie" else "series"
        entity = representative.get(entity_key) or records[0].get(entity_key) or {}
        title = _group_title(records, media_type, group["fallback_title"])
        item["title"] = title
        item["name"] = title
        item["clean_title"] = title
        item["media_type"] = media_type
        if entity.get("title"):
            item["base_title"] = entity.get("title")
        if entity.get("year") is not None:
            item["year"] = entity.get("year")
        if entity.get("tmdbId") is not None:
            item["tmdb_id"] = entity.get("tmdbId")
        if entity.get("tvdbId") is not None:
            item["tvdb_id"] = entity.get("tvdbId")
        if media_type == "show":
            seasons = {
                (r.get("episode") or {}).get("seasonNumber")
                for r in records
                if (r.get("episode") or {}).get("seasonNumber") is not None
            }
            if len(seasons) == 1:
                item["season"] = next(iter(seasons))
        if include_tags:
            item["_tags"] = sorted(group["tags"])
        if include_queue_records:
            item["_arr_records"] = list(records)
        visible.append(_apply_health(item, health, is_admin=is_admin))

    visible.sort(key=_sort_key, reverse=True)

    result = _telemetry(visible, connection_status=connection_status, reason=combined_reason)
    if degraded:
        result["degraded"] = degraded
    if circuit_breakers:
        result["circuit_breakers"] = circuit_breakers
    if include_queue_records and integration_errors:
        result["_integration_errors"] = integration_errors
    return result


async def get_admin_stuck_downloads_summary() -> dict[str, Any]:
    """Count stuck downloads for admin overview without full payload assembly.

    Skips per-user tag lookups (admins see all queue records), avoids fetching
    seeding torrents from qBittorrent by requesting only queue infohashes (plus
    non-seeding downloading torrents when any queue record lacks a hash), and
    counts stuck groups directly without building or sorting download dicts.
    """
    qb_configured = qbittorrent.configured
    radarr_configured = radarr.configured
    sonarr_configured = sonarr.configured

    if not qb_configured and not radarr_configured and not sonarr_configured:
        return {"stuck_count": 0, "needs_owner_count": 0, "degraded": {}}

    qb_paused = qb_configured and is_service_in_maintenance("qbittorrent")
    radarr_paused = radarr_configured and is_service_in_maintenance("radarr")
    sonarr_paused = sonarr_configured and is_service_in_maintenance("sonarr")

    # --- qBittorrent-only mode (neither Radarr nor Sonarr configured) --------
    if not radarr_configured and not sonarr_configured:
        if qb_paused:
            return {"stuck_count": 0, "needs_owner_count": 0, "degraded": {}}
        try:
            torrents = await qbittorrent.get_non_seeding_torrents_summary()
        except ServiceMaintenanceError:
            log.debug("qBittorrent skipped during stuck download count (maintenance mode)")
            return {"stuck_count": 0, "needs_owner_count": 0, "degraded": {}}
        except IntegrationError as exc:
            sanitized = log_integration_failure(
                log,
                "qBittorrent unavailable during stuck download count",
                exc,
            )
            return {
                "stuck_count": 0,
                "needs_owner_count": 0,
                "degraded": {"qbittorrent": sanitized},
            }
        verdicts = [
            diagnose(identity=torrent.get("hash") or torrent["name"], torrent=torrent)
            for torrent in torrents
        ]
        return {
            "stuck_count": sum(1 for v in verdicts if v),
            "needs_owner_count": sum(1 for v in verdicts if v and v.get("needs_owner")),
            "degraded": {},
        }

    # --- Fetch *arr queues (no tag lookups) and lightweight qBittorrent status
    transfer_res, radarr_res, sonarr_res = await asyncio.gather(
        qbittorrent.get_transfer_info() if (qb_configured and not qb_paused) else empty_dict(),
        radarr.get_queue() if (radarr_configured and not radarr_paused) else empty_list(),
        sonarr.get_queue() if (sonarr_configured and not sonarr_paused) else empty_list(),
        return_exceptions=True,
    )

    degraded: dict[str, str] = {}

    if qb_configured:
        if qb_paused or isinstance(transfer_res, ServiceMaintenanceError):
            qb_paused = True
            log.debug("qBittorrent skipped during stuck download count (maintenance mode)")
        elif isinstance(transfer_res, IntegrationError):
            degraded["qbittorrent"] = log_integration_failure(
                log,
                "qBittorrent unavailable during stuck download count",
                transfer_res,
            )
        elif isinstance(transfer_res, Exception):
            raise transfer_res

    radarr_queue: list[dict] = []
    if radarr_paused or isinstance(radarr_res, ServiceMaintenanceError):
        log.debug("Radarr skipped during stuck download count (maintenance mode)")
    elif isinstance(radarr_res, IntegrationError):
        degraded["radarr"] = log_integration_failure(
            log,
            "Radarr unavailable during stuck download count",
            radarr_res,
        )
    elif isinstance(radarr_res, Exception):
        raise radarr_res
    else:
        radarr_queue = list(radarr_res or [])

    sonarr_queue: list[dict] = []
    if sonarr_paused or isinstance(sonarr_res, ServiceMaintenanceError):
        log.debug("Sonarr skipped during stuck download count (maintenance mode)")
    elif isinstance(sonarr_res, IntegrationError):
        degraded["sonarr"] = log_integration_failure(
            log,
            "Sonarr unavailable during stuck download count",
            sonarr_res,
        )
    elif isinstance(sonarr_res, Exception):
        raise sonarr_res
    else:
        sonarr_queue = list(sonarr_res or [])

    queue_records: list[tuple[dict, str]] = []
    for records, media_type in ((radarr_queue, "movie"), (sonarr_queue, "show")):
        for record in records:
            if isinstance(record, dict):
                queue_records.append((record, media_type))

    if not queue_records:
        return {"stuck_count": 0, "needs_owner_count": 0, "degraded": degraded}

    # --- Fetch only matching queue hashes (plus active torrents if hashless) -
    torrents: list[dict[str, Any]] = []
    if qb_configured and not qb_paused and "qbittorrent" not in degraded:
        queue_hashes: set[str] = set()
        has_hashless = False
        for record, _ in queue_records:
            download_id = str(record.get("downloadId") or "").strip().lower()
            if download_id:
                queue_hashes.add(download_id)
            else:
                has_hashless = True

        try:
            if queue_hashes and has_hashless:
                by_hash, non_seeding = await asyncio.gather(
                    qbittorrent.get_torrents_summary(hashes=queue_hashes),
                    qbittorrent.get_non_seeding_torrents_summary(),
                )
                torrents = _merge_torrents_by_hash(by_hash, non_seeding)
            elif queue_hashes:
                torrents = await qbittorrent.get_torrents_summary(hashes=queue_hashes)
            else:
                torrents = await qbittorrent.get_non_seeding_torrents_summary()
        except ServiceMaintenanceError:
            log.debug("qBittorrent skipped during stuck download count (maintenance mode)")
        except IntegrationError as exc:
            degraded["qbittorrent"] = log_integration_failure(
                log,
                "qBittorrent unavailable, falling back to *arr queues only",
                exc,
            )

    torrent_index = _TorrentIndex(torrents)

    # --- Group queue records and count stuck groups --------------------------
    groups: dict[str, dict[str, Any]] = {}
    for record, media_type in queue_records:
        torrent = torrent_index.match(record)
        fallback_title = clean_torrent_name(str(record.get("title") or ""))
        key = queue_record_identity(
            record,
            media_type,
            torrent=torrent,
            fallback_title=fallback_title,
        )

        group = groups.setdefault(key, {"records": [], "torrent": torrent})
        group["records"].append(record)
        if group["torrent"] is None and torrent is not None:
            group["torrent"] = torrent

    stuck_count = 0
    needs_owner_count = 0
    for key, group in groups.items():
        representative = select_worst_arr_record(group["records"])
        verdict = diagnose(identity=key, torrent=group["torrent"], arr_record=representative)
        if verdict:
            stuck_count += 1
            if verdict.get("needs_owner"):
                needs_owner_count += 1

    return {"stuck_count": stuck_count, "needs_owner_count": needs_owner_count, "degraded": degraded}


_EPISODE_TAG_RE = re.compile(r"\bS(\d{1,2})E(\d{1,2})\b", re.IGNORECASE)
_SEASON_TAG_RE = re.compile(r"\bS(\d{1,2})\b", re.IGNORECASE)


def _match_torrents_by_title(
    torrents: list[dict[str, Any]],
    query: str,
) -> list[dict[str, Any]]:
    """Return torrents matching `query` ordered by best match first."""
    clean_query = re.sub(r"[^\w\s]", " ", (query or "").lower()).strip()
    query_words = set(clean_query.split())
    if not query_words:
        return []

    scored: list[tuple[tuple[float, int, float], dict[str, Any]]] = []
    for torrent in torrents:
        if not isinstance(torrent, dict):
            continue
        raw_name = str(torrent.get("title") or torrent.get("name") or "")
        cleaned = clean_torrent_name(raw_name)
        best_ratio = 0.0
        for candidate in (cleaned.lower(), raw_name.lower()):
            clean_title = re.sub(r"[^\w\s]", " ", candidate).strip()
            title_words = set(clean_title.split())
            if not title_words:
                continue
            ratio = len(query_words & title_words) / len(query_words)
            if clean_query in clean_title or clean_title in clean_query:
                ratio = max(ratio, 0.95)
            if ratio > best_ratio:
                best_ratio = ratio
        if best_ratio >= 0.4:
            is_dl = torrent.get("state") == "downloading"
            priority = 2 if is_dl else 1
            scored.append(((best_ratio, priority, float(torrent.get("progress") or 0)), torrent))

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [torrent for _, torrent in scored]


def _pick_torrent_for_entry(
    entry: dict[str, Any],
    all_entries: list[dict[str, Any]],
    title_matches: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Pick the best title-matched torrent for a hashless Arr queue entry."""
    if not title_matches:
        return None
    entry_season = entry.get("season")
    entry_episode = entry.get("episode")
    if entry_season is None and entry_episode is None:
        return title_matches[0]

    # Prefer exact episode match, then matching season pack, then unscoped torrent.
    for torrent in title_matches:
        label = str(torrent.get("title") or torrent.get("name") or "")
        ep_m = _EPISODE_TAG_RE.search(label)
        if ep_m and int(ep_m.group(1)) == entry_season and int(ep_m.group(2)) == entry_episode:
            return torrent

    for torrent in title_matches:
        label = str(torrent.get("title") or torrent.get("name") or "")
        if _EPISODE_TAG_RE.search(label):
            continue
        season_m = _SEASON_TAG_RE.search(label)
        if season_m and int(season_m.group(1)) == entry_season:
            return torrent

    for torrent in title_matches:
        label = str(torrent.get("title") or torrent.get("name") or "")
        if not _EPISODE_TAG_RE.search(label) and not _SEASON_TAG_RE.search(label):
            return torrent

    # Fallback: if the top torrent's SxxEyy/Sxx does not claim any other entry, allow it.
    top = title_matches[0]
    label = str(top.get("title") or top.get("name") or "")
    ep_m = _EPISODE_TAG_RE.search(label)
    if ep_m:
        s_num, e_num = int(ep_m.group(1)), int(ep_m.group(2))
        if any(
            d.get("season") == s_num and d.get("episode") == e_num
            for d in all_entries
            if isinstance(d, dict)
        ):
            return None
        return top
    season_m = _SEASON_TAG_RE.search(label)
    if season_m:
        s_num = int(season_m.group(1))
        if any(d.get("season") == s_num for d in all_entries if isinstance(d, dict)):
            return None
        return top
    return top


async def fetch_targeted_download_enrichment(
    entries: list[dict[str, Any]],
    *,
    title: str,
    is_admin: bool = False,
) -> dict[int, dict[str, Any]]:
    """Enrich matched Arr queue entries using scoped qBittorrent hash lookups.

    Queries ``qbittorrent.get_torrents_summary(hashes=...)`` only for the target
    item's infohashes, falls back to ``qbittorrent.get_non_seeding_torrents_summary()``
    only when a hash is missing (hashless entry or unmatched hash), and runs
    ``diagnose()`` only on the matched target torrent(s).
    """
    if not entries or not qbittorrent.configured or is_service_in_maintenance("qbittorrent"):
        return {}

    requested_hashes: set[str] = set()
    has_hashless = False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        download_id = str(
            entry.get("_download_id") or entry.get("downloadId") or ""
        ).strip().lower()
        if download_id:
            requested_hashes.add(download_id)
        else:
            has_hashless = True

    torrents: list[dict[str, Any]] = []
    try:
        if requested_hashes and has_hashless:
            by_hash, non_seeding = await asyncio.gather(
                qbittorrent.get_torrents_summary(hashes=requested_hashes),
                qbittorrent.get_non_seeding_torrents_summary(),
            )
            torrents = _merge_torrents_by_hash(by_hash, non_seeding)
        elif requested_hashes:
            torrents = await qbittorrent.get_torrents_summary(hashes=requested_hashes)
            matched_hashes = {
                h
                for t in torrents
                if isinstance(t, dict) and (h := str(t.get("hash") or "").strip().lower())
            }
            if not requested_hashes.issubset(matched_hashes):
                fallback_torrents = await qbittorrent.get_non_seeding_torrents_summary()
                torrents = _merge_torrents_by_hash(torrents, fallback_torrents)
        else:
            torrents = await qbittorrent.get_non_seeding_torrents_summary()
    except (ServiceMaintenanceError, IntegrationError) as exc:
        log.debug("Targeted qBittorrent enrichment skipped for %r: %s", title, exc)
        return {}

    if not torrents:
        return {}

    by_hash_map: dict[str, dict[str, Any]] = {}
    for torrent in torrents:
        if isinstance(torrent, dict) and (h := str(torrent.get("hash") or "").strip().lower()):
            by_hash_map[h] = torrent

    title_matches: list[dict[str, Any]] | None = None
    diagnosed_cache: dict[str, dict[str, Any]] = {}
    enriched: dict[int, dict[str, Any]] = {}

    for idx, entry in enumerate(entries):
        if not isinstance(entry, dict):
            continue
        download_id = str(
            entry.get("_download_id") or entry.get("downloadId") or ""
        ).strip().lower()
        torrent = by_hash_map.get(download_id) if download_id else None
        if torrent is None:
            if title_matches is None:
                title_matches = _match_torrents_by_title(torrents, title)
            torrent = _pick_torrent_for_entry(entry, entries, title_matches)
        if torrent is None:
            continue

        identity = (
            str(torrent.get("hash") or "").strip().lower()
            or str(torrent.get("name") or "")
        )
        if identity not in diagnosed_cache:
            item = dict(torrent)
            item["has_live_speed"] = True
            item.setdefault("title", clean_torrent_name(str(item.get("name") or "")))
            health = diagnose(identity=identity, torrent=torrent)
            diagnosed_cache[identity] = _apply_health(item, health, is_admin=is_admin)
        enriched[idx] = diagnosed_cache[identity]

    return enriched


async def find_user_download(
    user: User,
    query: str,
    telemetry: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Find a specific active download for this user matching query.

    Only searches within downloads the caller is authorized to view. Pass
    `telemetry` when the caller already has it: assembling it again means
    re-grouping every queue record and re-running every diagnosis for an
    answer that is already in hand.
    """
    if not query or not query.strip():
        return None

    if telemetry is None:
        telemetry = await get_filtered_download_telemetry(user)
    downloads = telemetry.get("downloads", [])
    if not downloads:
        return None

    clean_query = re.sub(r"[^\w\s]", " ", query.lower()).strip()
    query_words = set(clean_query.split())

    scored = []
    for item in downloads:
        title_text = (item.get("title") or item.get("name") or "").lower()
        clean_title = re.sub(r"[^\w\s]", " ", title_text).strip()
        title_words = set(clean_title.split())

        if not query_words:
            continue

        matched_words = query_words.intersection(title_words)
        ratio = len(matched_words) / len(query_words)

        if clean_query in clean_title or clean_title in clean_query:
            ratio = max(ratio, 0.95)

        if ratio >= 0.4:
            is_dl = item.get("state") == "downloading"
            priority = 2 if is_dl else 1
            scored.append(((ratio, priority, item.get("progress", 0)), item))

    if not scored:
        return None

    scored.sort(key=lambda s: s[0], reverse=True)
    return scored[0][1]


async def _empty_set() -> set[int]:
    return set()
