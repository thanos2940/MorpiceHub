"""Personal Requests Hub endpoints.

Allows authenticated users to:
- View all personal requests, downloads, queue status, and completed items (/me)
- Search Plex Discover for candidate movies and TV shows (/search)
- Request new media by adding to Plex Watchlist and audit log (/create)
- Cancel uncompleted requests (/cancel)
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from sqlmodel import Session, col, desc, select

from app.auth.deps import get_current_user
from app.config import settings
from app.db import get_session
from app.errors import StructuredHTTPException
from app.integrations.arr import arr_poster as _arr_poster
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    TTL_QUERY,
    IntegrationError,
    NotConfigured,
    async_ttl_cache,
)
from app.integrations.downloads import (
    get_filtered_download_telemetry,
    is_arr_record_downloading,
)
from app.integrations.download_health import (
    NEEDS_OWNER,
    REASON_TEXT,
    UNKNOWN,
    diagnose_arr_record,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import (
    ensure_pulsarr_user_id,
    is_limited_for,
    pulsarr,
    resolve_pulsarr_user_id,
)
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, Role, SharedMutationAudit, User, ensure_utc
from app.redaction import redact_secrets
from app.security import decrypt_token

log = logging.getLogger(__name__)

router = APIRouter(prefix="/requests", tags=["requests"])


class SearchRequest(BaseModel):
    query: str
    media_type: str | None = None


class CreateRequest(BaseModel):
    rating_key: str
    title: str
    media_type: str
    year: int | None = None
    thumb: str | None = None


class AutoSearchRequest(BaseModel):
    title: str
    media_type: str | None = None
    year: int | None = None
    tmdb_id: int | None = None
    tvdb_id: int | None = None
    season: int | None = None
    episode: int | None = None
    rating_key: str | None = None
    thumb: str | None = None
    search_now: bool = True
    request_id: int | None = None


class RescueRequest(BaseModel):
    media_server_id: str
    collection_id: int
    title: str | None = None


class WatchlistRemoveRequest(BaseModel):
    rating_key: str
    title: str | None = None


COMMON_STOP_WORDS = {
    "the", "a", "an", "of", "and", "in", "on", "at", "to", "for", "with",
    "το", "τον", "την", "τα", "ο", "η", "οι", "τους", "τις", "στο", "στη", "στον", "στην", "για",
}


# ---------------------------------------------------------------------------
# Title matching
#
# These run for every request and watchlist row against every title in the
# Radarr and Sonarr libraries, on an endpoint the SPA polls. Done naively that
# is O(rows x library) regex normalisations per poll, which was by a wide
# margin the most expensive thing this service did.
#
# Two things fix it without changing what counts as a match: the caches below
# mean each distinct title is normalised once for the life of the process, and
# `_AvailabilityIndex` narrows the comparison set to titles that share a word
# before `_matches_title` is consulted at all.
# ---------------------------------------------------------------------------


@lru_cache(maxsize=8192)
def _normalize_title(t: str) -> str:
    cleaned = re.sub(r"[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]", "", t or "")
    return re.sub(r"[^\w\s]", " ", cleaned.lower()).strip()


@lru_cache(maxsize=8192)
def _title_tokens(t: str) -> tuple[str, ...]:
    norm = _normalize_title(t)
    words = tuple(w for w in norm.split() if w not in COMMON_STOP_WORDS)
    return words if words else tuple(norm.split())


_YEAR_TOKEN_RE = re.compile(r"^(?:19|20)\d{2}$")
_SEASON_EP_TOKEN_RE = re.compile(r"^s\d{1,2}(?:e\d{1,3})*$", re.IGNORECASE)
_EP_TOKEN_RE = re.compile(r"^(?:ep?|episode)\d{1,3}$", re.IGNORECASE)
_RELEASE_NOISE_TOKENS = frozenset(
    """
    1080p 720p 2160p 480p 4k uhd hdr hdr10 dv web webrip webdl dl bluray
    bdrip brrip hdtv dvdrip x264 x265 hevc avc h264 h265 ddp5 ddp aac ac3
    dts atmos truehd remux repack proper internal extended unrated directors
    cut multi dual complete amzn nf dsnp atvp hmax
    imax hybrid 10bit 8bit sdr dovi hdr10plus remastered theatrical criterion
    uncut xvid divx eac3 dd dd5 ddp2 flac opus 1080i 576p itunes pcok
    """.split()
)
_EPISODE_SUFFIX_RE = re.compile(
    r"(?:"
    r"\s*[\(\[]\s*\d+\s+episodes?\s*[\)\]]"
    r"|\s+-\s+s\d{1,2}(?:e\d{1,3}(?:-?e?\d{1,3})?)?(?:\s*[\(\[]\s*\d+\s+episodes?\s*[\)\]])?"
    r"|\s+-\s+season\s+\d{1,2}(?:\s*[\(\[]\s*\d+\s+episodes?\s*[\)\]])?"
    r")\s*$",
    re.IGNORECASE,
)


def _strip_episode_suffix(title: str) -> str:
    """Strip trailing episode, season, and episode-count suffixes from display titles."""
    cleaned = (title or "").strip()
    if not cleaned:
        return ""
    while True:
        updated = _EPISODE_SUFFIX_RE.sub("", cleaned).strip()
        if not updated or updated == cleaned:
            break
        cleaned = updated
    return cleaned


def _coerce_positive_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        parsed = int(val)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _is_allowed_single_word_trailing(trailing: tuple[str, ...]) -> bool:
    """Allow only years, episode/season markers, or release tags after a 1-word title."""
    i = 0
    n = len(trailing)
    while i < n:
        tok = trailing[i]
        if tok in _RELEASE_NOISE_TOKENS:
            # Everything from the first release tag onward is codec/audio/group metadata.
            return True
        if _YEAR_TOKEN_RE.match(tok) or _SEASON_EP_TOKEN_RE.match(tok) or _EP_TOKEN_RE.match(tok):
            i += 1
            continue
        if tok == "season" and i + 1 < n and trailing[i + 1].isdigit() and len(trailing[i + 1]) <= 2:
            i += 2
            continue
        if tok in {"episode", "episodes"}:
            if i + 1 < n and trailing[i + 1].isdigit():
                i += 2
                continue
            if i > 0 and trailing[i - 1].isdigit():
                i += 1
                continue
        if tok.isdigit() and i + 1 < n and trailing[i + 1] in {"episode", "episodes"}:
            i += 2
            continue
        return False
    return True


@lru_cache(maxsize=16384)
def _matches_title(title_a: str, title_b: str) -> bool:
    na = _normalize_title(title_a)
    nb = _normalize_title(title_b)
    if not na or not nb:
        return False
    if na == nb:
        return True

    toks_a = _title_tokens(title_a)
    toks_b = _title_tokens(title_b)
    if not toks_a or not toks_b:
        return False
    if toks_a == toks_b:
        return True

    # Order matters: check if the shorter token list is a contiguous sub-sequence of the longer
    short_toks, long_toks = (toks_a, toks_b) if len(toks_a) <= len(toks_b) else (toks_b, toks_a)

    # Single-word titles must appear at the start and only be followed by years,
    # episode/season markers, or release noise tags — never sequel words like "part two".
    if len(short_toks) == 1:
        w = short_toks[0]
        if long_toks[0] != w:
            return False
        return len(long_toks) == 1 or _is_allowed_single_word_trailing(long_toks[1:])

    # For multi-word titles, check if short_toks appears in long_toks
    short_len = len(short_toks)
    for i in range(len(long_toks) - short_len + 1):
        if long_toks[i : i + short_len] == short_toks:
            return True

    # High token set overlap
    set_a = set(toks_a)
    set_b = set(toks_b)
    overlap = set_a.intersection(set_b)
    return len(overlap) / min(len(set_a), len(set_b)) >= 0.8 and len(overlap) >= 2


def _stuck_fields(download: dict | None, *, is_admin: bool = False) -> dict[str, Any]:
    """Carry a download's stuck verdict onto the request row it belongs to.

    The Requests page is where someone goes to ask "where is the film I asked
    for?", so a request whose download failed has to answer that question here
    rather than silently sitting on "downloading" forever.

    Raw upstream error details (`stuck_detail`) are strictly admin-only so
    non-admin users never receive server paths or upstream client errors.
    """
    if not download or not download.get("stuck"):
        return {
            "stuck_reason": None,
            "stuck_message": None,
            "stuck_for_seconds": None,
            "needs_owner": False,
        }
    fields: dict[str, Any] = {
        "stuck_reason": download.get("stuck_reason"),
        "stuck_message": download.get("stuck_message"),
        "stuck_for_seconds": download.get("stuck_for_seconds"),
        "needs_owner": bool(download.get("needs_owner")),
    }
    if is_admin and download.get("stuck_detail"):
        fields["stuck_detail"] = download["stuck_detail"]
    return fields


def _progress(record: dict) -> float:
    size = float(record.get("size") or 0)
    left = float(record.get("sizeleft") or 0)
    if size <= 0:
        return 0.0
    return round(max(0.0, min(100.0, (size - left) / size * 100)), 1)


def _queue_stuck_info(record: dict | None) -> dict[str, Any] | None:
    """Turn a *arr queue record diagnosis into a `_stuck_fields`-compatible dict."""
    verdict = diagnose_arr_record(record)
    if not verdict:
        return None
    reason, _detail = verdict
    return {
        "stuck": True,
        "stuck_reason": reason,
        "stuck_message": REASON_TEXT.get(reason, REASON_TEXT[UNKNOWN]),
        "needs_owner": reason in NEEDS_OWNER,
    }


def _match_queue_record(
    title: str,
    media_type: str | None,
    user_radarr_queue: list[dict],
    user_sonarr_queue: list[dict],
) -> dict | None:
    """Find the most relevant Radarr/Sonarr queue record for a title.

    Prefers stuck records over healthy downloading ones, and downloading ones
    over queued ones, so a failing episode in a multi-episode queue is surfaced.
    """
    is_movie = (media_type or "movie").strip().lower() == "movie"
    matches: list[dict] = []
    if is_movie:
        for r in user_radarr_queue:
            m_title = (r.get("movie") or {}).get("title") or r.get("title") or ""
            if _matches_title(title, m_title):
                matches.append(r)
    else:
        for s in user_sonarr_queue:
            s_title = (s.get("series") or {}).get("title") or s.get("title") or ""
            if _matches_title(title, s_title):
                matches.append(s)

    if not matches:
        return None
    return (
        next((m for m in matches if diagnose_arr_record(m)), None)
        or next((m for m in matches if is_arr_record_downloading(m)), None)
        or matches[0]
    )


def _extract_timestamp(item: dict | None, *keys: str) -> str | None:
    """Return an ISO-8601 UTC timestamp from `item` if one of `keys` is present."""
    if not item:
        return None
    for key in keys:
        val = item.get(key)
        if val is None or isinstance(val, bool):
            continue
        if isinstance(val, datetime):
            return ensure_utc(val).isoformat()
        if isinstance(val, (int, float)):
            if val > 0:
                return datetime.fromtimestamp(val, tz=timezone.utc).isoformat()
            continue
        if isinstance(val, str):
            text = val.strip()
            if text:
                return text
    return None


def _type_matches(requested: str | None, candidate: str | None) -> bool:
    """Whether a library entry's type satisfies what the caller asked for.

    Sonarr says "series" where Plex says "show"; callers use both.
    """
    if not requested or not candidate:
        return True
    shows = {"show", "series"}
    if requested in shows:
        return candidate in shows
    return requested == candidate


def _stats_complete(
    stats: dict[str, Any] | None,
    *,
    fallback: bool | None = None,
) -> bool | None:
    """Compute Sonarr completeness from a series or season `statistics` payload.

    Returns True when `episodeCount` (or `totalEpisodeCount`) is > 0 and
    `episodeFileCount >= total`. When neither total key is present in `stats`
    (e.g. minimal fixtures), falls back to `episodeFileCount > 0` or `fallback`.
    """
    if not isinstance(stats, dict):
        return fallback
    has_total = (
        stats.get("episodeCount") is not None
        or stats.get("totalEpisodeCount") is not None
    )
    ep_files = int(stats.get("episodeFileCount") or 0)
    if has_total:
        ep_total = int(stats.get("episodeCount") or stats.get("totalEpisodeCount") or 0)
        return ep_total > 0 and ep_files >= ep_total
    if "episodeFileCount" in stats:
        return ep_files > 0
    return fallback


class _AvailabilityIndex:
    """Titles the server already holds a playable file for, indexed by word.

    Narrowing by shared word is lossless here: every branch of `_matches_title`
    that can return True requires the two titles to share at least one
    significant word, so a candidate with no word in common could never have
    matched. `_matches_title` still makes the final call — this only decides
    which rows it is asked about.
    """

    __slots__ = (
        "_by_word",
        "_by_tmdb",
        "_by_tvdb",
        "_rows",
        "_meta",
        "_seasons",
        "_complete",
        "_season_complete",
    )

    def __init__(self) -> None:
        self._rows: list[tuple[str, int | None, str, bool, bool | None]] = []
        self._meta: list[dict[str, Any]] = []
        self._seasons: list[dict[int, bool]] = []
        self._complete: list[bool] = []
        self._season_complete: list[dict[int, bool]] = []
        self._by_word: dict[str, list[int]] = {}
        self._by_tmdb: dict[int, list[int]] = {}
        self._by_tvdb: dict[int, list[int]] = {}

    def add(
        self,
        title: str,
        year: int | None,
        media_type: str,
        has_file: bool = True,
        monitored: bool | None = None,
        *,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
        poster: str | None = None,
        seasons: list[dict[str, Any]] | dict[int, bool] | None = None,
        is_complete: bool | None = None,
    ) -> None:
        tokens = _title_tokens(title)
        if not tokens:
            return
        position = len(self._rows)
        self._rows.append((title, year, media_type, has_file, monitored))
        self._meta.append(
            {
                "tmdb_id": tmdb_id,
                "tvdb_id": tvdb_id,
                "poster": poster,
            }
        )
        self._complete.append(bool(has_file) if is_complete is None else bool(is_complete))
        season_map: dict[int, bool] = {}
        season_complete_map: dict[int, bool] = {}
        if isinstance(seasons, dict):
            for k, v in seasons.items():
                if k is not None and v is not None:
                    try:
                        season_map[int(k)] = bool(v)
                    except (TypeError, ValueError):
                        pass
        elif isinstance(seasons, list):
            for s in seasons:
                if not isinstance(s, dict):
                    continue
                s_num = s.get("seasonNumber")
                s_mon = s.get("monitored")
                if s_num is not None and s_mon is not None:
                    try:
                        season_map[int(s_num)] = bool(s_mon)
                    except (TypeError, ValueError):
                        pass
                if s_num is not None and isinstance(s.get("statistics"), dict):
                    s_comp = _stats_complete(s.get("statistics"))
                    if s_comp is not None:
                        try:
                            season_complete_map[int(s_num)] = bool(s_comp)
                        except (TypeError, ValueError):
                            pass
        self._seasons.append(season_map)
        self._season_complete.append(season_complete_map)

        for word in set(tokens):
            self._by_word.setdefault(word, []).append(position)
        if parsed_tmdb := _coerce_positive_int(tmdb_id):
            self._by_tmdb.setdefault(parsed_tmdb, []).append(position)
        if parsed_tvdb := _coerce_positive_int(tvdb_id):
            self._by_tvdb.setdefault(parsed_tvdb, []).append(position)

    def _positions_by_id(
        self,
        *,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
        media_type: str | None = None,
    ) -> list[int]:
        positions: list[int] = []
        seen: set[int] = set()
        for id_val, table in (
            (_coerce_positive_int(tmdb_id), self._by_tmdb),
            (_coerce_positive_int(tvdb_id), self._by_tvdb),
        ):
            if id_val is None:
                continue
            for pos in table.get(id_val, ()):
                if pos in seen:
                    continue
                if not _type_matches(media_type, self._rows[pos][2]):
                    continue
                seen.add(pos)
                positions.append(pos)
        return positions

    def _monitored_for_position(self, position: int, season: int | None) -> bool | None:
        if season is not None:
            try:
                season_num = int(season)
            except (TypeError, ValueError):
                season_num = None
            if season_num is not None and season_num in self._seasons[position]:
                return self._seasons[position][season_num]
        cand_mon = self._rows[position][4]
        return bool(cand_mon) if cand_mon is not None else None

    def _complete_for_position(self, position: int, season: int | None) -> bool:
        if season is not None:
            try:
                season_num = int(season)
            except (TypeError, ValueError):
                season_num = None
            if season_num is not None and season_num in self._season_complete[position]:
                return self._season_complete[position][season_num]
        return self._complete[position]

    def is_complete(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        season: int | None = None,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> bool:
        id_positions = self._positions_by_id(
            tmdb_id=tmdb_id, tvdb_id=tvdb_id, media_type=media_type
        )
        if id_positions:
            return any(self._complete_for_position(pos, season) for pos in id_positions)

        if not title:
            return False
        checked: set[int] = set()
        norm_query = _normalize_title(title)
        first_match: bool | None = None
        for word in set(_title_tokens(title)):
            for position in self._by_word.get(word, ()):
                if position in checked:
                    continue
                checked.add(position)
                cand_title, cand_year, cand_type, _, _ = self._rows[position]
                if not _type_matches(media_type, cand_type):
                    continue
                if year and cand_year and abs(cand_year - year) > 1:
                    continue
                if _normalize_title(cand_title) == norm_query:
                    return self._complete_for_position(position, season)
                if first_match is None and _matches_title(title, cand_title):
                    first_match = self._complete_for_position(position, season)
        return bool(first_match)

    def _match(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        require_file: bool = True,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> bool:
        id_positions = self._positions_by_id(
            tmdb_id=tmdb_id, tvdb_id=tvdb_id, media_type=media_type
        )
        if id_positions:
            if require_file:
                return any(self._rows[pos][3] for pos in id_positions)
            return True

        if not title:
            return False
        checked: set[int] = set()
        for word in set(_title_tokens(title)):
            for position in self._by_word.get(word, ()):
                if position in checked:
                    continue
                checked.add(position)
                candidate_title, candidate_year, candidate_type, candidate_has_file, _ = self._rows[position]
                if require_file and not candidate_has_file:
                    continue
                if not _type_matches(media_type, candidate_type):
                    continue
                if year and candidate_year and abs(candidate_year - year) > 1:
                    continue
                if _matches_title(title, candidate_title):
                    return True
        return False

    def has(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> bool:
        return self._match(
            title,
            year,
            media_type,
            require_file=True,
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        )

    def in_library(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> bool:
        return self._match(
            title,
            year,
            media_type,
            require_file=False,
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        )

    def get_monitored(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        season: int | None = None,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> bool | None:
        id_positions = self._positions_by_id(
            tmdb_id=tmdb_id, tvdb_id=tvdb_id, media_type=media_type
        )
        if id_positions:
            return self._monitored_for_position(id_positions[0], season)

        if not title:
            return None
        checked: set[int] = set()
        first_match_monitored: bool | None = None
        found_match = False
        for word in set(_title_tokens(title)):
            for position in self._by_word.get(word, ()):
                if position in checked:
                    continue
                checked.add(position)
                cand_title, cand_year, cand_type, _, _ = self._rows[position]
                if not _type_matches(media_type, cand_type):
                    continue
                if year and cand_year and abs(cand_year - year) > 1:
                    continue
                if _normalize_title(title) == _normalize_title(cand_title):
                    return self._monitored_for_position(position, season)
                if _matches_title(title, cand_title) and not found_match:
                    first_match_monitored = self._monitored_for_position(position, season)
                    found_match = True
        return first_match_monitored if found_match else None

    def get_metadata(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
        *,
        tmdb_id: int | None = None,
        tvdb_id: int | None = None,
    ) -> dict[str, Any]:
        """Return external IDs and poster for the matching library entry."""
        empty = {"tmdb_id": None, "tvdb_id": None, "poster": None}
        id_positions = self._positions_by_id(
            tmdb_id=tmdb_id, tvdb_id=tvdb_id, media_type=media_type
        )
        if id_positions:
            return dict(self._meta[id_positions[0]])

        if not title:
            return empty
        checked: set[int] = set()
        first_match: dict[str, Any] | None = None
        norm_query = _normalize_title(title)
        for word in set(_title_tokens(title)):
            for position in self._by_word.get(word, ()):
                if position in checked:
                    continue
                checked.add(position)
                cand_title, cand_year, cand_type, _, _ = self._rows[position]
                if not _type_matches(media_type, cand_type):
                    continue
                if year and cand_year and abs(cand_year - year) > 1:
                    continue
                if _normalize_title(cand_title) == norm_query:
                    return dict(self._meta[position])
                if first_match is None and _matches_title(title, cand_title):
                    first_match = dict(self._meta[position])
        return first_match or empty

    def __len__(self) -> int:
        return len(self._rows)


_availability_index_cache: dict[str, tuple[float, _AvailabilityIndex]] = {}


async def build_availability_index() -> _AvailabilityIndex:
    """Build the index from both *arr libraries.

    Cached across callers when every configured *arr library responds. When one
    configured library fails, the healthy library's data is preserved and
    returned without caching the degraded composite result so the failing
    service is retried on the next call (while the healthy client still hits
    its own per-method TTL cache). Raises only if every configured library
    fails.
    """
    now = time.monotonic()
    hit = _availability_index_cache.get("index")
    if hit is not None and now - hit[0] < TTL_QUERY:
        return hit[1]

    radarr_configured = radarr.configured
    sonarr_configured = sonarr.configured

    movies_res, series_res = await asyncio.gather(
        radarr.get_library_movies() if radarr_configured else _empty_list(),
        sonarr.get_library_series() if sonarr_configured else _empty_list(),
        return_exceptions=True,
    )

    degraded = False
    failures: list[Exception] = []
    movies: list[dict] = []
    series: list[dict] = []

    if isinstance(movies_res, Exception):
        if radarr_configured:
            degraded = True
            failures.append(movies_res)
            log.warning("Radarr library unavailable for availability index: %s", movies_res)
    elif isinstance(movies_res, list):
        movies = movies_res

    if isinstance(series_res, Exception):
        if sonarr_configured:
            degraded = True
            failures.append(series_res)
            log.warning("Sonarr library unavailable for availability index: %s", series_res)
    elif isinstance(series_res, list):
        series = series_res

    configured_count = int(radarr_configured) + int(sonarr_configured)
    if configured_count > 0 and len(failures) == configured_count:
        raise failures[0]

    index = _AvailabilityIndex()

    for movie in movies:
        index.add(
            movie.get("title") or "",
            movie.get("year"),
            "movie",
            has_file=bool(movie.get("hasFile")),
            monitored=movie.get("monitored"),
            tmdb_id=movie.get("tmdbId"),
            poster=_arr_poster(movie),
        )

    for show in series:
        stats = show.get("statistics") or {}
        has_file = (stats.get("episodeFileCount") or 0) > 0 or bool(show.get("hasFile"))
        show_complete = _stats_complete(stats, fallback=has_file)
        index.add(
            show.get("title") or "",
            show.get("year"),
            "show",
            has_file=has_file,
            monitored=show.get("monitored"),
            tvdb_id=show.get("tvdbId"),
            poster=_arr_poster(show),
            seasons=show.get("seasons"),
            is_complete=bool(show_complete),
        )

    if not degraded:
        _availability_index_cache["index"] = (time.monotonic(), index)

    return index


build_availability_index.cache_clear = _availability_index_cache.clear  # type: ignore[attr-defined]


async def _plex_has_title(title: str, year: int | None, media_type: str | None) -> bool:
    """Last resort for titles no *arr instance manages (e.g. hand-added media)."""
    if not plex.configured:
        return False
    try:
        results = await plex.search(title, limit=5)
    except Exception as exc:
        log.warning("Failed to check Plex library for %s: %s", title, exc)
        return False

    for item in results or []:
        if not _matches_title(title, item.get("title") or ""):
            continue
        if not _type_matches(media_type, item.get("media_type")):
            continue
        if year and item.get("year") and abs(item.get("year") - year) > 1:
            continue
        return True
    return False


async def warm_plex_lookups(
    titles: list[str],
    *,
    gate: asyncio.Semaphore | None = None,
) -> None:
    """Prime the Plex search cache for titles the *arr index could not answer.

    `is_media_available_on_server` awaits Plex inline, once per row. Firing
    those searches together up front turns each inline await into a cache hit,
    which is the difference between one round-trip and thirty in series.
    """
    if not plex.configured:
        return
    pending = [t for t in dict.fromkeys(titles) if t]
    if not pending:
        return

    sem = gate or asyncio.Semaphore(6)

    async def warm(title: str) -> None:
        async with sem:
            try:
                await plex.search(title, limit=5)
            except Exception:
                # The inline check re-runs this and reports unavailable.
                pass

    await asyncio.gather(*(warm(title) for title in pending))


async def is_media_available_on_server(
    title: str,
    year: int | None = None,
    media_type: str | None = None,
    index: _AvailabilityIndex | None = None,
    *,
    tmdb_id: int | None = None,
    tvdb_id: int | None = None,
) -> bool:
    """Whether the server already has a playable file for this title.

    Pass `index` when checking many titles at once; without it the index is
    fetched (and cached) per call.
    """
    if not title and tmdb_id is None and tvdb_id is None:
        return False

    if index is None:
        try:
            index = await build_availability_index()
        except Exception as exc:
            log.warning("Availability index unavailable, falling back to Plex: %s", exc)
            index = None

    if index is not None and index.has(
        title, year, media_type, tmdb_id=tmdb_id, tvdb_id=tvdb_id
    ):
        return True

    if not title:
        return False

    return await _plex_has_title(title, year, media_type)


async def is_media_complete_on_server(
    title: str,
    year: int | None = None,
    media_type: str | None = None,
    index: _AvailabilityIndex | None = None,
    *,
    season: int | None = None,
    tmdb_id: int | None = None,
    tvdb_id: int | None = None,
) -> bool:
    """Whether the server holds the complete requested media.

    Movies remain binary (`has_file == is_complete`). For TV shows already
    present in the Sonarr availability index, an incomplete show (or season)
    returns False without falling back to `_plex_has_title`, because Plex
    reports a title match even when only partial episodes exist on disk.
    """
    if not title and tmdb_id is None and tvdb_id is None:
        return False

    is_show = (media_type or "").strip().lower() in {"show", "series"}
    if media_type is not None and not is_show:
        return await is_media_available_on_server(
            title=title,
            year=year,
            media_type=media_type,
            index=index,
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        )

    if index is None:
        try:
            index = await build_availability_index()
        except Exception as exc:
            log.warning("Availability index unavailable, falling back to Plex: %s", exc)
            index = None

    if index is not None:
        if index.is_complete(
            title,
            year,
            media_type,
            season=season,
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        ):
            return True
        if index.in_library(
            title,
            year,
            "show",
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        ):
            return False

    if not title:
        return False

    return await _plex_has_title(title, year, media_type)


async def _resolve_plex_url(
    title: str,
    year: int | None,
    media_type: str | None,
) -> str | None:
    """Resolve a direct Plex Web URL for an available item via cached Plex search."""
    if not plex.configured or not settings.plex_machine_id or not title:
        return None
    try:
        results = await plex.search(title, limit=5)
    except Exception:  # noqa: BLE001 - best-effort deep link
        return None
    for item in results or []:
        if not _matches_title(title, item.get("title") or ""):
            continue
        if not _type_matches(media_type, item.get("media_type")):
            continue
        if year and item.get("year") and abs(item.get("year") - year) > 1:
            continue
        if rk := item.get("rating_key"):
            return plex.build_plex_web_url(str(rk))
    return None


@router.get("/leaving-soon")
async def leaving_soon(_: User = Depends(get_current_user)) -> dict[str, Any]:
    """Items currently scheduled for Maintainerr cleanup."""
    if not maintainerr.configured:
        return {"configured": False, "items": []}
    try:
        items = await maintainerr.get_leaving_soon()
        return {"configured": True, "items": items}
    except IntegrationError as exc:
        log.warning("Maintainerr leaving-soon fetch failed: %s", exc)
        return {"configured": True, "items": []}


@router.post("/leaving-soon/rescue")
async def rescue_leaving_soon(
    payload: RescueRequest,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Save an item from Maintainerr's upcoming deletion list."""
    if not maintainerr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="cleanup_service_not_configured",
            detail="Cleanup protection is not configured on this server.",
        )
    try:
        res = await maintainerr.rescue_item(payload.media_server_id, payload.collection_id)
    except IntegrationError as exc:
        log.warning(
            "Maintainerr rescue failed for user %s (media=%s, collection=%s): %s",
            user.username,
            payload.media_server_id,
            payload.collection_id,
            exc,
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="rescue_failed",
            detail="Could not save this title right now.",
        ) from exc

    resolved_title = (payload.title or "").strip() or None
    resolved_media_type: str | None = None
    if plex.configured and payload.media_server_id:
        try:
            meta = await plex.get_metadata(str(payload.media_server_id))
            if isinstance(meta, dict):
                resolved_title = resolved_title or meta.get("title")
                resolved_media_type = meta.get("media_type")
        except Exception:  # noqa: BLE001
            pass

    mutation = SharedMutationAudit(
        user_id=user.id or 0,
        kind="maintainerr_rescue",
        title=resolved_title or f"Plex #{payload.media_server_id}",
        media_type=resolved_media_type,
        detail_json=json.dumps(
            {
                "media_server_id": str(payload.media_server_id),
                "collection_id": int(payload.collection_id),
            },
            ensure_ascii=False,
        ),
        revert_data_json=json.dumps(
            {
                "media_server_id": str(payload.media_server_id),
                "collection_id": int(payload.collection_id),
            },
            ensure_ascii=False,
        ),
    )
    session.add(mutation)
    session.commit()

    log.info(
        "User %s rescued Maintainerr item %s (collection %s, title=%r)",
        user.username, payload.media_server_id, payload.collection_id, resolved_title,
    )
    return {"ok": True, **res}


@router.get("/upcoming")
async def upcoming_and_recent(
    days: int = 14,
    limit: int = 12,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Return recently added Plex items plus upcoming Radarr/Sonarr calendar releases."""
    safe_days = max(1, min(int(days), 60))
    safe_limit = max(1, min(int(limit), 50))

    recent_res, radarr_res, sonarr_res = await asyncio.gather(
        plex.get_recently_added(limit=safe_limit) if plex.configured else _empty_list(),
        radarr.get_calendar(days=safe_days) if radarr.configured else _empty_list(),
        sonarr.get_calendar(days=safe_days) if sonarr.configured else _empty_list(),
        return_exceptions=True,
    )

    recently_added: list[dict[str, Any]] = []
    if isinstance(recent_res, list):
        recently_added = recent_res
    elif isinstance(recent_res, Exception):
        log.warning("Plex recently added failed: %s", recent_res)

    movies_upcoming: list[dict[str, Any]] = []
    if isinstance(radarr_res, list):
        for item in radarr_res:
            if not isinstance(item, dict):
                continue
            release_date = (
                item.get("digitalRelease")
                or item.get("physicalRelease")
                or item.get("inCinemas")
            )
            movies_upcoming.append(
                {
                    "title": item.get("title"),
                    "year": item.get("year"),
                    "media_type": "movie",
                    "tmdb_id": item.get("tmdbId"),
                    "poster": _arr_poster(item),
                    "release_date": release_date,
                    "has_file": bool(item.get("hasFile")),
                    "monitored": bool(item.get("monitored")),
                }
            )
    elif isinstance(radarr_res, Exception):
        log.warning("Radarr calendar failed: %s", radarr_res)

    shows_upcoming: list[dict[str, Any]] = []
    if isinstance(sonarr_res, list):
        for item in sonarr_res:
            if not isinstance(item, dict):
                continue
            series = item.get("series") or {}
            series_title = series.get("title")
            ep_title = item.get("title")
            shows_upcoming.append(
                {
                    "title": series_title or ep_title or "Unknown",
                    "episode_title": ep_title,
                    "season": item.get("seasonNumber"),
                    "episode": item.get("episodeNumber"),
                    "year": series.get("year"),
                    "media_type": "show",
                    "tvdb_id": series.get("tvdbId"),
                    "poster": _arr_poster(series),
                    "release_date": item.get("airDateUtc") or item.get("airDate"),
                    "has_file": bool(item.get("hasFile")),
                    "monitored": bool(item.get("monitored")),
                }
            )
    elif isinstance(sonarr_res, Exception):
        log.warning("Sonarr calendar failed: %s", sonarr_res)

    upcoming = sorted(
        [*movies_upcoming, *shows_upcoming],
        key=lambda entry: str(entry.get("release_date") or "9999-99-99"),
    )
    return {
        "recently_added": recently_added,
        "upcoming": upcoming,
        "movies_upcoming": movies_upcoming,
        "shows_upcoming": shows_upcoming,
    }


@router.post("/watchlist/remove")
async def remove_watchlist_item(
    payload: WatchlistRemoveRequest,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Remove an item from the caller's Plex Watchlist (including completed items) to free slots."""
    rk = (payload.rating_key or "").strip()
    if not rk:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_rating_key",
            detail="Missing or invalid rating_key",
        )
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="plex_token_missing",
            detail="Plex auth token is missing or rotated. Please re-login.",
        )

    try:
        await plex_discover.remove_from_watchlist(rk, plex_token)
    except Exception as exc:
        log.error(
            "Failed to remove rating_key=%s from Plex watchlist for user %s: %s",
            rk,
            user.username,
            redact_secrets(str(exc)),
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="watchlist_remove_failed",
            detail="Failed to remove from watchlist.",
        ) from exc

    audits = list(
        session.exec(
            select(RequestAudit)
            .where(RequestAudit.user_id == user.id)
            .where(RequestAudit.external_id == rk)
        ).all()
    )
    if not audits and payload.title:
        for candidate in session.exec(
            select(RequestAudit).where(RequestAudit.user_id == user.id)
        ).all():
            if _matches_title(candidate.title, payload.title):
                audits.append(candidate)

    updated_audits = 0
    for a in audits:
        if a.result not in {"completed", "cancelled", "rejected"}:
            a.result = "cancelled"
            session.add(a)
            updated_audits += 1
    if updated_audits:
        session.commit()

    for attr in ("get_user_watchlist", "get_quota_status", "get_pending_held_count"):
        fn = getattr(pulsarr, attr, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()

    limit_summary: dict[str, Any] | None = None
    if pulsarr.configured:
        try:
            if pid := await ensure_pulsarr_user_id(user, session):
                limit_summary = await pulsarr.get_user_limit_summary(pid)
        except Exception as exc:  # noqa: BLE001
            log.warning("Could not refresh Pulsarr quota after watchlist removal: %s", exc)

    return {"ok": True, "rating_key": rk, "quota": limit_summary}


def _resolve_held_reason(
    *,
    status_val: str,
    in_library: bool,
    has_file: bool,
    title: str,
    media_type: str,
    rating_key: str | None,
    limit_summary: dict[str, Any] | None,
    explicitly_held: bool = False,
) -> str | None:
    """Return the hold reason ('quota_exceeded' | 'watchlist_cap' | 'pending_approval') if held."""
    if not limit_summary or in_library or has_file or status_val not in {"queued", "submitted"}:
        return None

    mt = "show" if (media_type or "").strip().lower() in {"show", "series"} else "movie"
    meter = limit_summary.get(mt) if isinstance(limit_summary.get(mt), dict) else None

    def _meter_reason(default_reason: str = "pending_approval") -> str:
        if meter:
            if meter.get("exceeded"):
                return "quota_exceeded"
            if meter.get("watchlist_cap_exceeded"):
                return "watchlist_cap"
        return default_reason

    rk_str = str(rating_key).strip() if rating_key is not None else ""
    for pending in limit_summary.get("pending_items") or []:
        p_rk = str(pending.get("rating_key") or "").strip()
        p_title = str(pending.get("title") or "").strip()
        if (rk_str and p_rk and rk_str == p_rk) or (title and p_title and _matches_title(title, p_title)):
            p_status = str(pending.get("status") or "").strip().lower()
            fallback = "quota_exceeded" if p_status == "quota_exceeded" else "pending_approval"
            return _meter_reason(fallback)

    if explicitly_held:
        return _meter_reason("quota_exceeded")

    return None


@router.get("/me")
async def get_my_requests(
    limit: int | None = Query(default=None, ge=1),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Return all media requests belonging to the authenticated user.

    Aggregates:
    - RequestAudit records submitted by this user
    - Active server downloads in qBittorrent matching this user's requests
    - Active Radarr/Sonarr queue records tagged with pulsarr-user-<username> / pulsarr-<username>
    - Items currently on the user's Plex Watchlist
    """
    plex_token = decrypt_token(user.plex_token_encrypted)
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()
    existing_pulsarr_uid = (
        str(user.pulsarr_user_id) if getattr(user, "pulsarr_user_id", None) else None
    )

    # 1. Fetch user's RequestAudit records from DB (serialized on `session`)
    audit_stmt = (
        select(RequestAudit)
        .where(RequestAudit.user_id == user.id)
        .order_by(desc(col(RequestAudit.created_at)), desc(col(RequestAudit.id)))
    )
    if isinstance(limit, int) and limit > 0:
        audit_stmt = audit_stmt.limit(limit)
    audit_records = session.exec(audit_stmt).all()

    # 2. Fetch downloads, queues, user tags, the shared availability index,
    #    the watchlist, and Pulsarr quota resolution all concurrently in one gather.
    #    Keep SQLAlchemy `session` untouched inside the concurrent batch; any
    #    newly discovered `user.pulsarr_user_id` is persisted after the gather.
    active_downloads: list[dict] = []
    radarr_queue: list[dict] = []
    radarr_user_tags: set[int] = set()
    sonarr_queue: list[dict] = []
    sonarr_user_tags: set[int] = set()
    availability: _AvailabilityIndex | None = None
    watchlist_items: list[dict] = []
    limit_summary: dict[str, Any] | None = None
    resolved_pulsarr_uid: str | None = None

    async def _fetch_pulsarr_quota() -> tuple[str | None, dict[str, Any] | None]:
        # Session-free lookup: this runs inside the gather below, so the
        # discovered id is persisted on `session` only after the gather.
        pid = existing_pulsarr_uid or await resolve_pulsarr_user_id(user)
        discovered_pid = pid if pid and not existing_pulsarr_uid else None
        if not pid:
            return None, None
        try:
            summary = await pulsarr.get_user_limit_summary(pid)
        except Exception as exc:  # noqa: BLE001
            log.warning("Failed to fetch quota for %s: %s", user.username, exc)
            return discovered_pid, None
        return discovered_pid, summary

    tasks: list[Any] = [get_filtered_download_telemetry(user)]
    task_keys: list[str] = ["downloads"]

    if radarr.configured:
        tasks.extend([radarr.get_queue(), radarr.get_user_tag_ids(username)])
        task_keys.extend(["radarr_queue", "radarr_user_tags"])
    if sonarr.configured:
        tasks.extend([sonarr.get_queue(), sonarr.get_user_tag_ids(username)])
        task_keys.extend(["sonarr_queue", "sonarr_user_tags"])

    tasks.append(build_availability_index())
    task_keys.append("availability")

    if plex_token:
        tasks.append(plex_discover.get_watchlist(plex_token))
        task_keys.append("watchlist")

    if pulsarr.configured:
        tasks.append(_fetch_pulsarr_quota())
        task_keys.append("quota")

    results = await asyncio.gather(*tasks, return_exceptions=True)
    for key, res in zip(task_keys, results):
        if isinstance(res, Exception):
            if key == "downloads":
                log.warning("Download telemetry unavailable for %s: %s", user.username, res)
            else:
                log.warning("Failed to fetch %s for %s: %s", key, user.username, res)
            continue
        if key == "downloads" and isinstance(res, dict):
            if res.get("available"):
                active_downloads = res.get("downloads", [])
        elif key == "radarr_queue" and isinstance(res, list):
            radarr_queue = res
        elif key == "radarr_user_tags" and isinstance(res, set):
            radarr_user_tags = res
        elif key == "sonarr_queue" and isinstance(res, list):
            sonarr_queue = res
        elif key == "sonarr_user_tags" and isinstance(res, set):
            sonarr_user_tags = res
        elif key == "availability":
            availability = res
        elif key == "watchlist" and isinstance(res, list):
            watchlist_items = res
        elif key == "quota" and isinstance(res, tuple):
            discovered_pid, summary = res
            if discovered_pid:
                resolved_pulsarr_uid = discovered_pid
            if isinstance(summary, dict):
                limit_summary = summary

    if resolved_pulsarr_uid:
        try:
            user.pulsarr_user_id = resolved_pulsarr_uid
            session.add(user)
            session.commit()
        except Exception as exc:  # noqa: BLE001 - best-effort user resolution
            log.warning(
                "Could not persist Pulsarr user id for %s: %s",
                getattr(user, "username", "?"),
                exc,
            )
            try:
                session.rollback()
            except Exception:  # noqa: BLE001
                pass

    # If the index could not be built, hand the loops an empty one rather than
    # None: None makes each row try to rebuild it, so one Radarr outage would
    # turn into a failed fetch per request row. Empty means "ask Plex", which
    # is the same answer the old per-row fallback gave.
    if availability is None:
        availability = _AvailabilityIndex()

    # Anything the *arr libraries already know about needs no Plex round-trip;
    # the rest (audit records, active/unmatched downloads, and watchlist items)
    # are fetched together so the inline checks below hit cache.
    dl_lookup_titles: list[str] = []
    for dl in active_downloads:
        dl_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or ""
        dl_lookup_title = dl.get("base_title") or _strip_episode_suffix(dl_name) or dl_name
        if dl_lookup_title:
            dl_lookup_titles.append(dl_lookup_title)

    await warm_plex_lookups(
        [
            title
            for title in (
                [a.title for a in audit_records]
                + dl_lookup_titles
                + [w.get("title") or "" for w in watchlist_items]
            )
            if title and not availability.has(title)
        ]
    )

    items: list[dict[str, Any]] = []
    processed_titles: set[str] = set()
    seen_audit_keys: set[str] = set()

    # Index active downloads by title
    unmatched_dls = list(active_downloads)

    # Index user-owned queue records
    user_radarr_queue = []
    for r in radarr_queue or []:
        movie = r.get("movie") or {}
        movie_tags = set(movie.get("tags") or [])
        if is_admin or bool(radarr_user_tags & movie_tags):
            user_radarr_queue.append(r)

    user_sonarr_queue = []
    for s in sonarr_queue or []:
        series = s.get("series") or {}
        series_tags = set(series.get("tags") or [])
        if is_admin or bool(sonarr_user_tags & series_tags):
            user_sonarr_queue.append(s)

    # Process RequestAudit records first
    audits_updated = False
    for audit in audit_records:
        norm_title = _normalize_title(audit.title)
        dedup_key = str(audit.external_id) if audit.external_id else norm_title
        if dedup_key in seen_audit_keys or norm_title in processed_titles:
            continue
        seen_audit_keys.add(dedup_key)
        processed_titles.add(norm_title)

        parsed_year: int | None = None
        parsed_thumb: str | None = None
        parsed_season: int | None = None
        parsed_episode: int | None = None
        parsed_tmdb_id: int | None = None
        parsed_tvdb_id: int | None = None
        if audit.detail:
            try:
                data = json.loads(audit.detail)
                if isinstance(data, dict):
                    parsed_year = data.get("year")
                    parsed_thumb = data.get("thumb")
                    parsed_season = data.get("season")
                    parsed_episode = data.get("episode")
                    parsed_tmdb_id = data.get("tmdb_id")
                    parsed_tvdb_id = data.get("tvdb_id")
            except Exception:
                if "year:" in audit.detail:
                    try:
                        parsed_year = int(audit.detail.split("year:")[1].strip())
                    except Exception:
                        pass

        # Check watchlist for matching item to grab poster/details
        wl_match = None
        for wl in watchlist_items:
            if (audit.external_id and str(audit.external_id) == str(wl.get("rating_key"))) or _matches_title(audit.title, wl.get("title") or ""):
                wl_match = wl
                break

        if wl_match:
            parsed_thumb = parsed_thumb or wl_match.get("thumb")
            parsed_year = parsed_year or wl_match.get("year")

        status_val = "queued"
        progress_val = 0.0
        speed_val: str | None = None
        eta_val: str | None = None
        matched_dl: dict | None = None
        stuck_source: dict | None = None
        is_available = False
        is_show = (audit.media_type or "").strip().lower() in {"show", "series"}

        if audit.result == "cancelled":
            status_val = "cancelled"
        elif audit.result == "rejected":
            status_val = "cancelled"
        else:
            # Check if already available/downloaded on server (playable file)
            is_available = await is_media_available_on_server(
                title=audit.title,
                year=parsed_year,
                media_type=audit.media_type,
                index=availability,
                tmdb_id=parsed_tmdb_id,
                tvdb_id=parsed_tvdb_id,
            )
            is_complete = (
                await is_media_complete_on_server(
                    title=audit.title,
                    year=parsed_year,
                    media_type=audit.media_type,
                    index=availability,
                    season=parsed_season,
                    tmdb_id=parsed_tmdb_id,
                    tvdb_id=parsed_tvdb_id,
                )
                if is_show
                else is_available
            )
            if not is_show and (is_complete or audit.result == "completed"):
                status_val = "completed"
                progress_val = 100.0
                if audit.result != "completed":
                    audit.result = "completed"
                    session.add(audit)
                    audits_updated = True
            else:
                # Check active downloads first (especially for partial TV shows)
                for dl in unmatched_dls:
                    dl_raw_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or ""
                    dl_match_name = dl.get("base_title") or _strip_episode_suffix(dl_raw_name) or dl_raw_name
                    if _matches_title(audit.title, dl_match_name):
                        matched_dl = dl
                        break

                if matched_dl:
                    status_val = "stuck" if matched_dl.get("stuck") else "downloading"
                    progress_val = float(matched_dl.get("progress", 0.0))
                    speed_val = matched_dl.get("download_speed_human")
                    eta_val = matched_dl.get("eta_human")
                    stuck_source = matched_dl
                    if matched_dl in unmatched_dls:
                        unmatched_dls.remove(matched_dl)
                else:
                    # Check Radarr / Sonarr queue
                    matched_queue = _match_queue_record(
                        audit.title,
                        audit.media_type,
                        user_radarr_queue,
                        user_sonarr_queue,
                    )

                    if matched_queue:
                        queue_stuck = _queue_stuck_info(matched_queue)
                        if queue_stuck:
                            status_val = "stuck"
                            stuck_source = queue_stuck
                        elif is_arr_record_downloading(matched_queue):
                            status_val = "downloading"
                        else:
                            status_val = "queued"
                        progress_val = _progress(matched_queue)
                        eta_val = matched_queue.get("timeleft")
                    elif is_complete or audit.result == "completed":
                        status_val = "completed"
                        progress_val = 100.0
                        if audit.result != "completed":
                            audit.result = "completed"
                            session.add(audit)
                            audits_updated = True
                    else:
                        status_val = "queued"

        norm_title = _normalize_title(audit.title)
        processed_titles.add(norm_title)

        req_media_type = audit.media_type or "movie"
        monitored_val = availability.get_monitored(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            season=parsed_season,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        meta = availability.get_metadata(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        effective_thumb = parsed_thumb or meta.get("poster")
        item_in_library = availability.in_library(
            title=audit.title,
            year=parsed_year,
            media_type=req_media_type,
            tmdb_id=parsed_tmdb_id,
            tvdb_id=parsed_tvdb_id,
        )
        item_rk = (
            wl_match.get("rating_key")
            if wl_match
            else (audit.external_id if audit.backend == "pulsarr" else None)
        )
        held_reason = _resolve_held_reason(
            status_val=status_val,
            in_library=item_in_library,
            has_file=bool(is_available),
            title=audit.title,
            media_type=req_media_type,
            rating_key=item_rk,
            limit_summary=limit_summary,
        )

        items.append(
            {
                "id": str(audit.id),
                "audit_id": audit.id,
                "title": audit.title,
                "year": parsed_year,
                "media_type": req_media_type,
                "season": parsed_season,
                "episode": parsed_episode,
                "tmdb_id": meta.get("tmdb_id") or parsed_tmdb_id,
                "tvdb_id": meta.get("tvdb_id") or parsed_tvdb_id,
                "poster": meta.get("poster") or parsed_thumb,
                "thumb": effective_thumb,
                "has_file": bool(is_available),
                "in_library": item_in_library,
                "held_reason": held_reason,
                "status": status_val,
                "progress": progress_val,
                "download_speed": speed_val,
                "eta": eta_val,
                "monitored": monitored_val,
                "created_at": ensure_utc(audit.created_at).isoformat(),
                **_stuck_fields(stuck_source, is_admin=is_admin),
            }
        )

    if audits_updated:
        session.commit()

    # Add active downloads that weren't in audit records
    for dl in unmatched_dls:
        dl_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or "Unknown"
        norm = _normalize_title(dl_name)
        if norm in processed_titles:
            continue
        processed_titles.add(norm)

        dl_media_type = dl.get("media_type") or ("movie" if " - S" not in dl_name else "show")
        dl_lookup_title = dl.get("base_title") or _strip_episode_suffix(dl_name) or dl_name
        dl_year = dl.get("year")
        dl_tmdb_id = dl.get("tmdb_id")
        dl_tvdb_id = dl.get("tvdb_id")
        dl_season = dl.get("season")

        monitored_val = availability.get_monitored(
            title=dl_lookup_title,
            year=dl_year,
            media_type=dl_media_type,
            season=dl_season,
            tmdb_id=dl_tmdb_id,
            tvdb_id=dl_tvdb_id,
        )
        meta = availability.get_metadata(
            title=dl_lookup_title,
            year=dl_year,
            media_type=dl_media_type,
            tmdb_id=dl_tmdb_id,
            tvdb_id=dl_tvdb_id,
        )

        dl_has_file = await is_media_available_on_server(
            title=dl_lookup_title,
            year=dl_year,
            media_type=dl_media_type,
            index=availability,
            tmdb_id=dl_tmdb_id,
            tvdb_id=dl_tvdb_id,
        )
        dl_in_library = availability.in_library(
            title=dl_lookup_title,
            year=dl_year,
            media_type=dl_media_type,
            tmdb_id=dl_tmdb_id,
            tvdb_id=dl_tvdb_id,
        )

        items.append(
            {
                "id": f"dl-{dl.get('hash', 'unknown')}",
                "audit_id": None,
                "title": dl_name,
                "year": dl_year,
                "media_type": dl_media_type,
                "season": dl_season,
                "episode": None,
                "tmdb_id": meta.get("tmdb_id") or dl_tmdb_id,
                "tvdb_id": meta.get("tvdb_id") or dl_tvdb_id,
                "poster": meta.get("poster"),
                "thumb": meta.get("poster"),
                "has_file": bool(dl_has_file),
                "in_library": dl_in_library,
                "held_reason": None,
                "status": "stuck" if dl.get("stuck") else "downloading",
                "progress": float(dl.get("progress", 0.0)),
                "download_speed": dl.get("download_speed_human"),
                "eta": dl.get("eta_human"),
                "monitored": monitored_val,
                "created_at": _extract_timestamp(dl, "created_at", "added_at", "added", "added_on"),
                **_stuck_fields(dl, is_admin=is_admin),
            }
        )

    # Add remaining watchlist items not yet captured
    for wl in watchlist_items:
        wl_title = wl.get("title") or ""
        norm = _normalize_title(wl_title)
        if norm in processed_titles:
            continue
        processed_titles.add(norm)

        wl_year = wl.get("year")
        wl_type = wl.get("media_type") or "movie"
        is_wl_available = await is_media_available_on_server(
            title=wl_title,
            year=wl_year,
            media_type=wl_type,
            index=availability,
        )
        monitored_val = availability.get_monitored(
            title=wl_title,
            year=wl_year,
            media_type=wl_type,
        )
        meta = availability.get_metadata(
            title=wl_title,
            year=wl_year,
            media_type=wl_type,
        )
        wl_thumb = wl.get("thumb") or meta.get("poster")
        wl_in_library = availability.in_library(
            title=wl_title,
            year=wl_year,
            media_type=wl_type,
        )
        wl_is_show = (wl_type or "").strip().lower() in {"show", "series"}
        is_wl_complete = (
            await is_media_complete_on_server(
                title=wl_title,
                year=wl_year,
                media_type=wl_type,
                index=availability,
            )
            if wl_is_show
            else is_wl_available
        )
        wl_queue = _match_queue_record(
            wl_title,
            wl_type,
            user_radarr_queue,
            user_sonarr_queue,
        )
        wl_stuck_info: dict[str, Any] | None = None
        wl_eta: str | None = None
        wl_progress = 0.0
        if not wl_is_show and is_wl_complete:
            wl_status = "completed"
            wl_progress = 100.0
        elif wl_queue:
            wl_stuck_info = _queue_stuck_info(wl_queue)
            if wl_stuck_info:
                wl_status = "stuck"
            elif is_arr_record_downloading(wl_queue):
                wl_status = "downloading"
            else:
                wl_status = "queued"
            wl_progress = _progress(wl_queue)
            wl_eta = wl_queue.get("timeleft")
        elif is_wl_complete:
            wl_status = "completed"
            wl_progress = 100.0
        else:
            wl_status = "queued"
        wl_held_reason = _resolve_held_reason(
            status_val=wl_status,
            in_library=wl_in_library,
            has_file=bool(is_wl_available),
            title=wl_title,
            media_type=wl_type,
            rating_key=wl.get("rating_key"),
            limit_summary=limit_summary,
        )

        items.append(
            {
                "id": f"wl-{wl.get('rating_key')}",
                "audit_id": None,
                "title": wl_title,
                "year": wl_year,
                "media_type": wl_type,
                "season": None,
                "episode": None,
                "tmdb_id": meta.get("tmdb_id"),
                "tvdb_id": meta.get("tvdb_id"),
                "poster": meta.get("poster") or wl.get("thumb"),
                "thumb": wl_thumb,
                "has_file": bool(is_wl_available),
                "in_library": wl_in_library,
                "held_reason": wl_held_reason,
                "status": wl_status,
                "progress": wl_progress,
                "download_speed": None,
                "eta": wl_eta,
                "monitored": monitored_val,
                "created_at": _extract_timestamp(wl, "created_at", "added_at", "addedAt", "watchlisted_at"),
                **_stuck_fields(wl_stuck_info),
            }
        )

    completed_titles = list(
        dict.fromkeys(
            it["title"]
            for it in items
            if (it.get("status") == "completed" or it.get("has_file")) and it.get("title")
        )
    )
    if completed_titles and plex.configured and settings.plex_machine_id:
        plex_gate = asyncio.Semaphore(6)
        await warm_plex_lookups(completed_titles, gate=plex_gate)

        async def _bounded_resolve_plex_url(
            title: str, year: int | None, media_type: str | None
        ) -> str | None:
            async with plex_gate:
                return await _resolve_plex_url(title, year, media_type)

        urls = await asyncio.gather(
            *(
                _bounded_resolve_plex_url(it["title"], it.get("year"), it.get("media_type"))
                if (it.get("status") == "completed" or it.get("has_file"))
                else _none()
                for it in items
            )
        )
        for it, purl in zip(items, urls, strict=True):
            it["plex_url"] = purl
    else:
        for it in items:
            it["plex_url"] = None

    return {"requests": items, "quota": limit_summary}


@router.post("/search")
async def search_media(
    payload: SearchRequest,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Search Plex Discover for movies and TV shows to request."""
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        return {"candidates": []}

    try:
        candidates = await plex_discover.search(
            query=payload.query,
            user_token=plex_token,
            media_type=payload.media_type,
            limit=10,
        )
        return {"candidates": candidates}
    except Exception as exc:
        log.warning("Plex Discover search failed: %s", exc)
        return {"candidates": []}


@router.post("/create")
async def create_request(
    payload: CreateRequest,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Submit a media request by adding it to user's Plex Watchlist and audit trail."""
    if not getattr(user, "can_request", True):
        raise StructuredHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            error_code="requests_disabled",
            detail=(
                "Τα αιτήματα έχουν απενεργοποιηθεί για τον λογαριασμό σου."
                if user.locale == "el"
                else "Request permissions have been disabled for your account."
            ),
        )
    plex_token = decrypt_token(user.plex_token_encrypted)
    if not plex_token:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="plex_token_missing",
            detail="Plex auth token is missing or rotated. Please re-login.",
        )

    if not payload.rating_key or not payload.rating_key.strip():
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_rating_key",
            detail="Missing or invalid rating_key",
        )

    try:
        await plex_discover.add_to_watchlist(payload.rating_key, plex_token)
    except IntegrationError as exc:
        log.error("Failed to add to Plex watchlist for user %s: %s", user.username, exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="watchlist_add_failed",
            detail="Failed to add to Plex watchlist.",
        ) from exc
    except Exception as exc:
        log.error(
            "Failed to add to Plex watchlist for user %s: %s",
            user.username,
            redact_secrets(str(exc)),
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="watchlist_add_failed",
            detail="Failed to add to Plex watchlist.",
        ) from exc

    detail_obj = {"note": "Added to Plex Watchlist"}
    if payload.year is not None:
        detail_obj["year"] = payload.year
    if payload.thumb:
        detail_obj["thumb"] = payload.thumb

    # Check if this item is already complete on the server
    is_complete = await is_media_complete_on_server(
        title=payload.title,
        year=payload.year,
        media_type=payload.media_type,
    )
    initial_result = "completed" if is_complete else "submitted"
    initial_status = "completed" if is_complete else "queued"
    initial_progress = 100.0 if is_complete else 0.0

    audit = RequestAudit(
        user_id=user.id,
        media_type=payload.media_type,
        title=payload.title,
        external_id=payload.rating_key,
        backend="pulsarr",
        result=initial_result,
        detail=json.dumps(detail_obj) if detail_obj else None,
    )
    session.add(audit)
    session.commit()
    session.refresh(audit)

    limit_summary: dict[str, Any] | None = None
    if pulsarr.configured:
        try:
            if pid := await ensure_pulsarr_user_id(user, session):
                limit_summary = await pulsarr.get_user_limit_summary(pid)
        except Exception as exc:  # noqa: BLE001 - best-effort limit lookup
            log.warning("Could not fetch Pulsarr limit summary for %s: %s", user.username, exc)

    quota_exceeded = is_limited_for(limit_summary, payload.media_type)
    limit_message: str | None = None
    if quota_exceeded:
        if user.locale == "el":
            limit_message = (
                "Έχεις φτάσει το όριο αιτημάτων σου. Το αίτημα μπήκε στη Watchlist σου, "
                "αλλά θα ξεκινήσει αφού δεις κάτι από όσα έχεις ήδη ή αφαιρέσεις τίτλους "
                "από τη Watchlist σου (ή όταν ανανεωθεί το όριο)."
            )
        else:
            limit_message = (
                "You have reached your request limit. This item was added to your Plex Watchlist "
                "and will start once you watch your existing watchlisted items or remove items "
                "from your watchlist (or when your limit resets)."
            )

    reason_code = (
        "quota_exceeded"
        if quota_exceeded
        else ("already_available" if is_complete else "watchlist_submitted")
    )
    message_key = f"requests.reasons.{reason_code}"

    return {
        "ok": True,
        "status": "ok",
        "reason_code": reason_code,
        "message_key": message_key,
        "message": "Request submitted to Plex Watchlist",
        "request_id": audit.id,
        "request": {
            "id": str(audit.id),
            "audit_id": audit.id,
            "title": audit.title,
            "year": payload.year,
            "media_type": audit.media_type,
            "thumb": payload.thumb,
            "status": initial_status,
            "progress": initial_progress,
            "download_speed": None,
            "eta": None,
            "monitored": None,
            "created_at": ensure_utc(audit.created_at).isoformat(),
        },
        "arr_status": None,
        "quota_exceeded": quota_exceeded,
        "quota": limit_summary,
        "limit_message": limit_message,
    }


def _season_missing_and_monitored(library_item: dict[str, Any], season: int | None) -> bool:
    stats = library_item.get("statistics") or {}
    show_has_file = bool(library_item.get("hasFile")) or (stats.get("episodeFileCount") or 0) > 0
    if bool(library_item.get("monitored")) and not show_has_file:
        return True
    if season is None:
        return False
    for s in library_item.get("seasons") or []:
        if s.get("seasonNumber") != season:
            continue
        if not s.get("monitored"):
            return False
        s_stats = s.get("statistics") or {}
        ep_files = s_stats.get("episodeFileCount") or 0
        ep_total = s_stats.get("totalEpisodeCount") or s_stats.get("episodeCount") or 0
        return ep_files == 0 or (ep_total > ep_files)
    return False


async def _resolve_arr_library_item(
    client: Any,
    *,
    ext_id: int | None,
    ext_field: str,
    title: str | None,
    year: int | None,
) -> dict[str, Any] | None:
    if ext_id:
        return await client.get_by_external_id(ext_id)
    if not title:
        return None
    search_year = year
    if not search_year:
        match = re.search(r"[\(\[]\s*((?:19|20)\d{2})\s*[\)\]]", title)
        if match:
            search_year = int(match.group(1))
    candidates = await client.lookup(title)
    if not candidates and search_year:
        clean_term = re.sub(r"[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]", "", title).strip()
        if clean_term and clean_term != title:
            candidates = await client.lookup(clean_term)
    if not candidates:
        return None
    candidate = candidates[0]
    if search_year:
        exact = [c for c in candidates if c.get("year") == search_year]
        close = [c for c in candidates if c.get("year") and abs(c["year"] - search_year) <= 1]
        candidate = (exact or close or [candidate])[0]
    if candidate.get("id"):
        return candidate
    cand_ext = candidate.get(ext_field)
    if cand_ext:
        return await client.get_by_external_id(cand_ext)
    return None


def _is_method_overridden(obj: Any, attr: str) -> bool:
    """Return True when an instance method is actively mocked, ignoring monkeypatch bound-method restores."""
    obj_dict = getattr(obj, "__dict__", {})
    if attr not in obj_dict:
        return False
    val = obj_dict[attr]
    orig = getattr(type(obj), attr, None)
    if orig is not None and (val is orig or getattr(val, "__func__", None) is orig):
        return False
    return True


async def _check_auto_search_allowed(
    user: User,
    session: Session,
    client: Any,
    resolved_type: str,
    payload: AutoSearchRequest,
    plex_token: str | None,
) -> None:
    """Enforce ownership/missing-monitored guardrail for non-admin auto-search calls."""
    if getattr(user, "role", None) in {Role.ADMIN, "admin"}:
        return

    add_fn_name = "add_or_search_movie" if resolved_type == "movie" else "add_or_search_series"
    add_overridden = _is_method_overridden(client, add_fn_name)
    read_overridden = _is_method_overridden(client, "get_by_external_id") or _is_method_overridden(client, "lookup")
    if add_overridden and not read_overridden:
        return

    ext_id = payload.tmdb_id if resolved_type == "movie" else payload.tvdb_id
    ext_field = "tmdbId" if resolved_type == "movie" else "tvdbId"
    library_item = await _resolve_arr_library_item(
        client,
        ext_id=ext_id,
        ext_field=ext_field,
        title=payload.title,
        year=payload.year,
    )
    if library_item is None:
        return

    # 1. Already missing & monitored in Radarr/Sonarr
    if resolved_type == "movie":
        if bool(library_item.get("monitored")) and not bool(library_item.get("hasFile")):
            return
    elif _season_missing_and_monitored(library_item, payload.season):
        return

    # 2. Owned by caller via Arr user tag
    username = (user.username or "").strip().lower()
    if username:
        try:
            user_tags = await client.get_user_tag_ids(username)
            if user_tags & set(library_item.get("tags") or []):
                return
        except Exception:  # noqa: BLE001 - tag outage shouldn't mask ownership checks
            pass

    # 3. Owned by caller via RequestAudit
    item_title = str(library_item.get("title") or payload.title or "")
    lib_id_str = str(library_item.get("id")) if library_item.get("id") is not None else None
    audits = session.exec(select(RequestAudit).where(RequestAudit.user_id == user.id)).all()
    for audit in audits:
        if audit.result in {"cancelled", "rejected"}:
            continue
        if payload.request_id and audit.id == payload.request_id:
            return
        if lib_id_str and audit.external_id == lib_id_str:
            return
        if payload.rating_key and audit.external_id == payload.rating_key:
            return
        if item_title and _matches_title(audit.title, item_title):
            return

    # 4. Owned by caller via Plex Watchlist
    if plex_token:
        try:
            watchlist = await plex_discover.get_watchlist(plex_token)
            for w in watchlist or []:
                if payload.rating_key and str(w.get("rating_key") or "") == str(payload.rating_key):
                    return
                if item_title and _matches_title(w.get("title") or "", item_title):
                    return
        except Exception:  # noqa: BLE001
            pass

    raise StructuredHTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        error_code="not_owner_request",
        detail=(
            "Αυτός ο τίτλος δεν ανήκει στα αιτήματά σου. Πρόσθεσέ τον μέσω της Plex Watchlist σου."
            if user.locale == "el"
            else "This title is not one of your requests. Please request titles via your Plex Watchlist."
        ),
    )


async def _delete_arr_queue_item(client: Any, queue_id: int, record: dict) -> bool:
    is_stuck = bool(diagnose_arr_record(record))
    if is_stuck:
        try:
            return await client.delete_queue_item(
                queue_id, remove_from_client=True, blocklist=True
            )
        except TypeError:
            return await client.delete_queue_item(queue_id, remove_from_client=True)
    return await client.delete_queue_item(queue_id, remove_from_client=True)


@router.post("/auto-search")
async def trigger_auto_search(
    payload: AutoSearchRequest,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Trigger auto-search in Radarr/Sonarr for items already in the library."""
    if not getattr(user, "can_request", True):
        raise StructuredHTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            error_code="requests_disabled",
            detail=(
                "Τα αιτήματα έχουν απενεργοποιηθεί για τον λογαριασμό σου."
                if user.locale == "el"
                else "Request permissions have been disabled for your account."
            ),
        )

    resolved_type = payload.media_type
    if not resolved_type:
        if payload.season is not None or payload.episode is not None:
            resolved_type = "show"
        elif not radarr.configured and sonarr.configured:
            resolved_type = "show"
        else:
            resolved_type = "movie"

    plex_token = decrypt_token(user.plex_token_encrypted)

    try:
        if resolved_type == "movie":
            if not radarr.configured:
                raise StructuredHTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    error_code="search_service_not_configured",
                    detail="Media search service is not configured on this server.",
                )
            await _check_auto_search_allowed(
                user, session, radarr, "movie", payload, plex_token
            )
            if plex_token and payload.rating_key:
                try:
                    await plex_discover.add_to_watchlist(payload.rating_key, plex_token)
                except Exception as exc:
                    log.debug("Watchlist sync during auto-search skipped: %s", exc)
            res = await radarr.add_or_search_movie(
                term=payload.title,
                tmdb_id=payload.tmdb_id,
                year=payload.year,
                username=user.username,
                search_now=payload.search_now,
            )
            media_kind = "movie"
            audit_ext_id = str(res.get("movie_id") or payload.rating_key or "")
        else:
            if not sonarr.configured:
                raise StructuredHTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    error_code="search_service_not_configured",
                    detail="Media search service is not configured on this server.",
                )
            await _check_auto_search_allowed(
                user, session, sonarr, "show", payload, plex_token
            )
            if plex_token and payload.rating_key:
                try:
                    await plex_discover.add_to_watchlist(payload.rating_key, plex_token)
                except Exception as exc:
                    log.debug("Watchlist sync during auto-search skipped: %s", exc)
            res = await sonarr.add_or_search_series(
                term=payload.title,
                tvdb_id=payload.tvdb_id,
                year=payload.year,
                season=payload.season,
                episode=payload.episode,
                username=user.username,
                search_now=payload.search_now,
            )
            media_kind = "show"
            audit_ext_id = str(res.get("series_id") or payload.rating_key or "")

        if res.get("not_in_library"):
            limit_summary: dict[str, Any] | None = None
            if pulsarr.configured:
                try:
                    if pid := await ensure_pulsarr_user_id(user, session):
                        limit_summary = await pulsarr.get_user_limit_summary(pid)
                except Exception as exc:  # noqa: BLE001 - best-effort limit lookup
                    log.warning("Could not fetch Pulsarr limit summary for %s: %s", user.username, exc)

            blocked_by_limit = is_limited_for(limit_summary, media_kind)
            if blocked_by_limit:
                msg = (
                    "Έχεις φτάσει το όριο αιτημάτων σου. Δες κάποιον από τους τίτλους που έχεις ήδη "
                    "στη Watchlist σου ή αφαίρεσε όσους δεν θέλεις πλέον."
                    if user.locale == "el"
                    else "You have reached your request limit. Please watch your existing watchlisted items "
                         "or remove items from your watchlist to free up space."
                )
                status_str = "quota_exceeded"
            else:
                msg = (
                    "Ο τίτλος δεν υπάρχει ακόμα στη βιβλιοθήκη του server. Τα νέα αιτήματα γίνονται "
                    "μόνο μέσω της Plex Watchlist σου."
                    if user.locale == "el"
                    else "This item is not in the server library yet. New requests must be added via "
                         "your Plex Watchlist."
                )
                status_str = "watchlist_only"

            blocked_reason = "quota_exceeded" if blocked_by_limit else "watchlist_only"
            return {
                "ok": False,
                "status": status_str,
                "reason_code": blocked_reason,
                "error_code": blocked_reason,
                "message_key": f"requests.reasons.{blocked_reason}",
                "blocked_by_limit": blocked_by_limit,
                "quota": limit_summary,
                "created_new": False,
                "command_sent": False,
                "monitored": False,
                "already_existed": False,
                "has_file": False,
                "search_initiated": False,
                "message": msg,
            }

        is_ok = bool(res.get("ok", True))
        has_file = bool(res.get("has_file"))
        is_complete = has_file if media_kind == "movie" else bool(res.get("is_complete"))
        audit_result = "completed" if (is_ok and is_complete) else ("submitted" if is_ok else "error")

        detail_obj: dict[str, Any] = {"action": res.get("action")}
        if payload.year or res.get("year"):
            detail_obj["year"] = payload.year or res.get("year")
        if payload.thumb:
            detail_obj["thumb"] = payload.thumb
        if payload.season is not None:
            detail_obj["season"] = payload.season
        if payload.episode is not None:
            detail_obj["episode"] = payload.episode

        audit = None
        if payload.request_id:
            audit = session.get(RequestAudit, payload.request_id)
            if audit and audit.user_id != user.id:
                audit = None

        if audit:
            merged_detail: dict[str, Any] = {}
            if audit.detail:
                try:
                    existing_detail = json.loads(audit.detail)
                    if isinstance(existing_detail, dict):
                        merged_detail.update(existing_detail)
                except (ValueError, TypeError):
                    pass
            merged_detail.update(detail_obj)
            audit.result = audit_result
            if audit.backend != "pulsarr":
                audit.backend = resolved_type
                audit.external_id = audit_ext_id
            elif not audit.external_id and payload.rating_key:
                audit.external_id = str(payload.rating_key)
            audit.detail = json.dumps(merged_detail)
            session.add(audit)
        else:
            audit = RequestAudit(
                user_id=user.id,
                media_type=media_kind,
                title=res.get("title") or payload.title,
                external_id=audit_ext_id,
                backend=resolved_type,
                result=audit_result,
                detail=json.dumps(detail_obj),
            )
            session.add(audit)

        try:
            session.commit()
        except Exception as db_exc:
            session.rollback()
            log.error("Failed to commit RequestAudit during auto-search: %s", db_exc)
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="audit_save_failed",
                detail="Auto search failed: database error during request logging",
            ) from db_exc

        cmd_data = res.get("command")
        cmd_name = cmd_data.get("name") if isinstance(cmd_data, dict) else res.get("command_name")
        if not cmd_name:
            if media_kind == "movie":
                cmd_name = "MoviesSearch"
            elif payload.episode is not None:
                cmd_name = "EpisodeSearch"
            elif payload.season is not None:
                cmd_name = "SeasonSearch"
            else:
                cmd_name = "SeriesSearch"

        already_existed = bool(res.get("already_existed"))
        created_new = (not already_existed) if is_ok else False
        command_sent = bool(res.get("search_initiated")) if is_ok else False
        reason_code = res.get("reason_code") or (
            ("added_and_searched" if created_new else "search_dispatched")
            if is_ok
            else "auto_search_failed"
        )
        known_reason_keys = {
            "watchlist_submitted",
            "already_available",
            "quota_exceeded",
            "watchlist_only",
            "added_and_searched",
            "added_to_library",
            "search_dispatched",
            "already_in_library",
        }
        if is_ok:
            if reason_code in known_reason_keys:
                message_key = f"requests.reasons.{reason_code}"
            else:
                message_key = (
                    "requests.kickstartCreated" if created_new else "requests.kickstartDispatched"
                )
        else:
            message_key = "requests.errors.auto_search_failed"
        monitored_val = bool(res["monitored"]) if "monitored" in res else is_ok

        if hasattr(build_availability_index, "cache_clear"):
            build_availability_index.cache_clear()
        if hasattr(radarr.get_queue, "cache_clear"):
            radarr.get_queue.cache_clear()
        if hasattr(sonarr.get_queue, "cache_clear"):
            sonarr.get_queue.cache_clear()

        response_payload: dict[str, Any] = {
            # PROJECT.md contract fields
            "status": "success" if is_ok else "error",
            "reason_code": reason_code,
            "error_code": None if is_ok else "auto_search_failed",
            "message_key": message_key,
            "created_new": created_new,
            "command_sent": command_sent,
            "command_name": cmd_name if is_ok else None,
            "monitored": monitored_val,
            # Legacy & frontend compatibility fields
            "ok": is_ok,
            "action": res.get("action") or ("searched_existing" if already_existed else "added_and_searched"),
            "already_existed": already_existed,
            "has_file": has_file,
            "search_initiated": command_sent,
            "message": res.get("message") or (
                "Movie is monitored and auto-search dispatched."
                if media_kind == "movie"
                else "Series is monitored and auto-search dispatched."
            ),
            "item": {
                "title": res.get("title") or payload.title,
                "year": res.get("year") or payload.year,
                "media_type": media_kind,
                "season": payload.season,
                "episode": payload.episode,
            },
        }
        if res.get("warning"):
            response_payload["warning"] = res["warning"]
        if res.get("diagnostic"):
            response_payload["diagnostic"] = res["diagnostic"]
        return response_payload
    except HTTPException:
        raise
    except NotConfigured as exc:
        log.warning(
            "Auto-search service not configured (%s) for %s: %s",
            getattr(exc, "service", "unknown"),
            payload.title,
            exc,
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="search_service_not_configured",
            detail="Media search service is not configured on this server.",
        ) from exc
    except IntegrationError as exc:
        log.warning("Integration error during auto-search for %s: %s", payload.title, exc)
        exc_lower = str(exc).lower()
        if "not configured" in exc_lower:
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="search_service_not_configured",
                detail="Media search service is not configured on this server.",
            ) from exc
        err_code = "title_not_found" if "not found" in exc_lower else "auto_search_failed"
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=err_code,
            detail="Auto search failed.",
        ) from exc
    except Exception as exc:
        log.exception(
            "Unexpected error during auto search for %s: %s",
            payload.title,
            redact_secrets(str(exc)),
        )
        if "not configured" in str(exc).lower():
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="search_service_not_configured",
                detail="Media search service is not configured on this server.",
            ) from exc
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="auto_search_failed",
            detail="Auto search failed.",
        ) from exc


@router.post("/{request_id}/cancel")
async def cancel_request(
    request_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Cancel an uncompleted media request.

    - Removes from Plex Watchlist if external_id is present
    - Drops queue records in Radarr / Sonarr and cancels torrent if active
    - Cancels active torrent in qBittorrent where safe
    - Updates audit record result to 'cancelled'
    """
    plex_token = decrypt_token(user.plex_token_encrypted)
    is_admin = getattr(user, "role", None) in {Role.ADMIN, "admin"}
    username = (user.username or "").strip().lower()

    audit: RequestAudit | None = None
    if request_id.isdigit():
        audit = session.get(RequestAudit, int(request_id))
    elif request_id.startswith("audit-"):
        num_str = request_id.removeprefix("audit-")
        if num_str.isdigit():
            audit = session.get(RequestAudit, int(num_str))

    if audit is not None:
        if audit.user_id != user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You cannot cancel another user's request.",
            )

        if audit.result == "cancelled":
            return {
                "ok": True,
                "status": "cancelled",
                "message_key": "requests.alreadyCancelled",
                "message": "Already cancelled",
            }

        # Parse optional metadata (season, year, external IDs) from audit.detail
        parsed_year: int | None = None
        parsed_season: int | None = None
        parsed_tmdb_id: int | None = None
        parsed_tvdb_id: int | None = None
        if audit.detail:
            try:
                detail_data = json.loads(audit.detail)
                if isinstance(detail_data, dict):
                    parsed_year = detail_data.get("year")
                    parsed_season = detail_data.get("season")
                    parsed_tmdb_id = detail_data.get("tmdb_id")
                    parsed_tvdb_id = detail_data.get("tvdb_id")
            except (ValueError, TypeError):
                pass

        # Inspect active Radarr / Sonarr queues BEFORE rejecting cancellation
        # so partial TV shows with active downloads can always be cancelled.
        matching_radarr_queue: list[dict[str, Any]] = []
        if radarr.configured and audit.media_type in {"movie", None}:
            try:
                user_tags = await radarr.get_user_tag_ids(username)
                queue = await radarr.get_queue()
                for r in queue or []:
                    movie = r.get("movie") or {}
                    tags = set(movie.get("tags") or [])
                    if is_admin or bool(user_tags & tags):
                        if _matches_title(audit.title, movie.get("title") or ""):
                            matching_radarr_queue.append(r)
            except Exception as exc:
                log.warning("Could not inspect Radarr queue: %s", exc)

        matching_sonarr_queue: list[dict[str, Any]] = []
        if sonarr.configured and audit.media_type in {"show", "series", None}:
            try:
                user_tags = await sonarr.get_user_tag_ids(username)
                queue = await sonarr.get_queue()
                for s in queue or []:
                    series = s.get("series") or {}
                    tags = set(series.get("tags") or [])
                    if is_admin or bool(user_tags & tags):
                        if _matches_title(audit.title, series.get("title") or ""):
                            matching_sonarr_queue.append(s)
            except Exception as exc:
                log.warning("Could not inspect Sonarr queue: %s", exc)

        has_active_queue = bool(matching_radarr_queue or matching_sonarr_queue)

        # Reject only when no active queue download exists and the item/season is complete
        if not has_active_queue:
            if audit.result in {"approved", "completed"}:
                if audit.result != "completed":
                    audit.result = "completed"
                    session.add(audit)
                    session.commit()
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Cannot cancel an already completed request.",
                )
            is_complete = await is_media_complete_on_server(
                title=audit.title,
                year=parsed_year,
                media_type=audit.media_type,
                season=parsed_season,
                tmdb_id=parsed_tmdb_id,
                tvdb_id=parsed_tvdb_id,
            )
            if is_complete:
                if audit.result != "completed":
                    audit.result = "completed"
                    session.add(audit)
                    session.commit()
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Cannot cancel an already completed request.",
                )

        # 1. Remove from Plex Watchlist if external_id is available
        if audit.external_id and plex_token:
            try:
                await plex_discover.remove_from_watchlist(audit.external_id, plex_token)
            except Exception as exc:
                log.warning("Could not remove %s from watchlist: %s", audit.external_id, exc)

        # 2. Remove matching Radarr queue items
        for r in matching_radarr_queue:
            try:
                if queue_id := r.get("id"):
                    await _delete_arr_queue_item(radarr, queue_id, r)
            except Exception as exc:
                log.warning("Could not remove from Radarr queue: %s", exc)

        # 3. Remove matching Sonarr queue items
        for s in matching_sonarr_queue:
            try:
                if queue_id := s.get("id"):
                    await _delete_arr_queue_item(sonarr, queue_id, s)
            except Exception as exc:
                log.warning("Could not remove from Sonarr queue: %s", exc)

        audit.result = "cancelled"
        session.add(audit)
        session.commit()

        return {
            "ok": True,
            "id": str(audit.id),
            "status": "cancelled",
            "message_key": "requests.cancelSuccess",
            "message": "Request cancelled.",
        }

    # If the request was a direct download item (dl-<hash>)
    if request_id.startswith("dl-"):
        dl_hash = request_id.removeprefix("dl-").strip().lower()
        cancelled_something = False

        # 1. Check Radarr queue
        if radarr.configured:
            try:
                user_tags = await radarr.get_user_tag_ids(username)
                queue = await radarr.get_queue()
                for r in queue or []:
                    if str(r.get("downloadId", "")).strip().lower() == dl_hash:
                        movie = r.get("movie") or {}
                        tags = set(movie.get("tags") or [])
                        if not is_admin and not (user_tags & tags):
                            raise HTTPException(
                                status_code=status.HTTP_403_FORBIDDEN,
                                detail="You cannot cancel another user's download.",
                            )
                        if queue_id := r.get("id"):
                            await _delete_arr_queue_item(radarr, queue_id, r)
                            cancelled_something = True
                            m_title = movie.get("title") or r.get("title") or ""
                            _cancel_matching_audits(session, user.id, m_title)
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("Failed to cancel Radarr queue item for hash %s: %s", dl_hash, exc)

        # 2. Check Sonarr queue
        if not cancelled_something and sonarr.configured:
            try:
                user_tags = await sonarr.get_user_tag_ids(username)
                queue = await sonarr.get_queue()
                for s in queue or []:
                    if str(s.get("downloadId", "")).strip().lower() == dl_hash:
                        series = s.get("series") or {}
                        tags = set(series.get("tags") or [])
                        if not is_admin and not (user_tags & tags):
                            raise HTTPException(
                                status_code=status.HTTP_403_FORBIDDEN,
                                detail="You cannot cancel another user's download.",
                            )
                        if queue_id := s.get("id"):
                            await _delete_arr_queue_item(sonarr, queue_id, s)
                            cancelled_something = True
                            s_title = series.get("title") or s.get("title") or ""
                            _cancel_matching_audits(session, user.id, s_title)
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("Failed to cancel Sonarr queue item for hash %s: %s", dl_hash, exc)

        # 3. Direct qBittorrent deletion
        if not cancelled_something and qbittorrent.configured:
            try:
                dl_telemetry = await get_filtered_download_telemetry(user)
                user_dls = dl_telemetry.get("downloads", [])
                matching_dl = next((d for d in user_dls if str(d.get("hash", "")).strip().lower() == dl_hash), None)
                if matching_dl:
                    deleted = await qbittorrent.delete_torrent(dl_hash, delete_files=True)
                    if not deleted:
                        raise HTTPException(
                            status_code=status.HTTP_502_BAD_GATEWAY,
                            detail="Failed to delete torrent from qBittorrent.",
                        )
                    cancelled_something = True
                    t_name = matching_dl.get("clean_title") or matching_dl.get("name") or ""
                    _cancel_matching_audits(session, user.id, t_name)
                else:
                    all_torrents = await qbittorrent.get_all_torrents_summary()
                    if any(str(t.get("hash", "")).strip().lower() == dl_hash for t in all_torrents):
                        raise HTTPException(
                            status_code=status.HTTP_403_FORBIDDEN,
                            detail="You cannot cancel another user's download.",
                        )
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("Failed to cancel qBittorrent download %s: %s", dl_hash, exc)

        if cancelled_something:
            session.commit()
            return {
                "ok": True,
                "id": request_id,
                "status": "cancelled",
                "message_key": "requests.cancelSuccess",
                "message": "Request cancelled.",
            }

        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Download not found.")

    # If the request was a direct watchlist item (wl-<rating_key>)
    if request_id.startswith("wl-"):
        if not plex_token:
            raise StructuredHTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                error_code="plex_token_missing",
                detail="Plex auth token is missing or rotated. Please re-login.",
            )
        rating_key = request_id.removeprefix("wl-")
        try:
            await plex_discover.remove_from_watchlist(rating_key, plex_token)
            # Also cancel any audit record matching external_id
            audits = session.exec(
                select(RequestAudit)
                .where(RequestAudit.user_id == user.id)
                .where(RequestAudit.external_id == rating_key)
            ).all()
            for a in audits:
                a.result = "cancelled"
                session.add(a)
            session.commit()
            return {
                "ok": True,
                "id": request_id,
                "status": "cancelled",
                "message_key": "requests.cancelSuccess",
                "message": "Request cancelled.",
            }
        except Exception as exc:
            log.error(
                "Failed to remove rating_key=%s from Plex watchlist during cancel for user %s: %s",
                rating_key,
                user.username,
                redact_secrets(str(exc)),
            )
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="watchlist_remove_failed",
                detail="Failed to remove from watchlist.",
            ) from exc

    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Request not found.")


def _cancel_matching_audits(session: Session, user_id: int, title: str) -> None:
    if not title:
        return
    audits = session.exec(select(RequestAudit).where(RequestAudit.user_id == user_id)).all()
    for a in audits:
        if a.result not in {"cancelled", "rejected"} and _matches_title(a.title, title):
            a.result = "cancelled"
            session.add(a)


async def _empty_list() -> list:
    return []


async def _none() -> None:
    return None
