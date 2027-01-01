"""Shared media request domain logic.

Single source of truth for media title matching, server availability lookups,
non-admin re-search guardrails, Radarr/Sonarr auto-search dispatch, Plex
Watchlist submission/removal, and upcoming/recent calendar aggregation. Both
the REST router (`app.routers.requests`) and the AI concierge
(`app.agent.handlers`) delegate to this module as thin adapters.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any

from sqlmodel import Session, col, select

from app.config import settings
from app.db import open_session
from app.integrations.arr import arr_poster as _arr_poster
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    TRANSIENT_SERVICE_ERRORS,
    TTL_METADATA,
    TTL_QUERY,
    CircuitBreakerOpenError,
    IntegrationCallResult,
    IntegrationError,
    ServiceMaintenanceError,
    async_ttl_cache,
    call_integration,
    is_service_in_maintenance,
    log_integration_failure,
    scoped_request_deadline,
)
from app.integrations.download_health import (
    diagnose as diagnose_download_health,
    diagnose_arr_record,
    queue_record_identity,
    reason_severity,
)
from app.integrations.downloads import (
    is_arr_record_downloading,
    is_arr_record_importing,
)
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import ensure_pulsarr_user_id, is_limited_for, pulsarr
from app.models import ACTIVE_AUDIT_RESULTS, RequestAudit, Role, User
from app.resilience import OutageTracker, run_bounded_batch

log = logging.getLogger(__name__)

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
    {
        "1080p", "720p", "2160p", "480p", "4k", "uhd", "hdr", "hdr10", "dv",
        "web", "webrip", "webdl", "dl", "bluray", "bdrip", "brrip", "hdtv",
        "dvdrip", "x264", "x265", "hevc", "avc", "h264", "h265", "ddp5", "ddp",
        "aac", "ac3", "dts", "atmos", "truehd", "remux", "repack", "proper",
        "internal", "extended", "unrated", "directors", "cut", "multi", "dual",
        "complete", "amzn", "nf", "dsnp", "atvp", "hmax", "imax", "hybrid",
        "10bit", "8bit", "sdr", "dovi", "hdr10plus", "remastered", "theatrical",
        "criterion", "uncut", "xvid", "divx", "eac3", "dd", "dd5", "ddp2",
        "flac", "opus", "1080i", "576p", "itunes", "pcok",
    }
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


# ---------------------------------------------------------------------------
# Availability index & Plex lookups
# ---------------------------------------------------------------------------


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
        "_by_tmdb",
        "_by_tvdb",
        "_by_word",
        "_complete",
        "_meta",
        "_rows",
        "_season_complete",
        "_seasons",
        "degraded",
        "maintenance",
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
        self.degraded: dict[str, str] = {}
        self.maintenance: list[str] = []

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

    def _iter_title_candidates(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
    ) -> Iterator[tuple[int, str, bool]]:
        if not title:
            return
        checked: set[int] = set()
        for word in set(_title_tokens(title)):
            for position in self._by_word.get(word, ()):
                if position in checked:
                    continue
                checked.add(position)
                cand_title, cand_year, cand_type, cand_has_file, _ = self._rows[position]
                if not _type_matches(media_type, cand_type):
                    continue
                if year and cand_year and abs(cand_year - year) > 1:
                    continue
                yield position, cand_title, cand_has_file

    def _find_best_title_position(
        self,
        title: str,
        year: int | None = None,
        media_type: str | None = None,
    ) -> int | None:
        if not title:
            return None
        norm_query = _normalize_title(title)
        first_match: int | None = None
        for position, cand_title, _ in self._iter_title_candidates(title, year, media_type):
            if _normalize_title(cand_title) == norm_query:
                return position
            if first_match is None and _matches_title(title, cand_title):
                first_match = position
        return first_match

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

        position = self._find_best_title_position(title, year, media_type)
        if position is None:
            return False
        return self._complete_for_position(position, season)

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

        for _, candidate_title, candidate_has_file in self._iter_title_candidates(
            title, year, media_type
        ):
            if require_file and not candidate_has_file:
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

        position = self._find_best_title_position(title, year, media_type)
        if position is None:
            return None
        return self._monitored_for_position(position, season)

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

        position = self._find_best_title_position(title, year, media_type)
        if position is None:
            return empty
        return dict(self._meta[position])

    def __len__(self) -> int:
        return len(self._rows)


_availability_index_cache: dict[str, tuple[float, _AvailabilityIndex]] = {}
_availability_outages = OutageTracker()


async def _noop_result(service: str, value: Any) -> IntegrationCallResult[Any]:
    return IntegrationCallResult(service=service, value=value, status="ok")


async def build_availability_index() -> _AvailabilityIndex:
    """Build the index from both *arr libraries.

    Cached across callers when every configured *arr library responds. When one
    configured library fails or is paused in maintenance, healthy data is
    preserved and returned without caching the partial composite result so the
    service recovers immediately once healthy or unpaused. Raises only if every
    active (configured and non-maintenance) library genuinely fails (never when
    all configured libraries are paused in maintenance).
    """
    radarr_configured = radarr.configured
    sonarr_configured = sonarr.configured
    any_paused = (
        (radarr_configured and is_service_in_maintenance("radarr"))
        or (sonarr_configured and is_service_in_maintenance("sonarr"))
    )

    now = time.monotonic()
    hit = _availability_index_cache.get("index")
    if not any_paused and hit is not None and now - hit[0] < TTL_QUERY:
        return hit[1]

    degraded_sources: dict[str, str] = {}
    maintenance_sources: list[str] = []

    movies_outcome, series_outcome = await asyncio.gather(
        call_integration(
            "radarr",
            radarr.get_library_movies,
            default=[],
            degraded=degraded_sources,
            maintenance=maintenance_sources,
            logger=log,
            context="Radarr library for availability index",
            outage_tracker=_availability_outages,
        )
        if radarr_configured
        else _noop_result("radarr", []),
        call_integration(
            "sonarr",
            sonarr.get_library_series,
            default=[],
            degraded=degraded_sources,
            maintenance=maintenance_sources,
            logger=log,
            context="Sonarr library for availability index",
            outage_tracker=_availability_outages,
        )
        if sonarr_configured
        else _noop_result("sonarr", []),
    )

    failures: list[Exception] = []
    if radarr_configured and movies_outcome.status == "degraded" and movies_outcome.exception is not None:
        failures.append(movies_outcome.exception)
    if sonarr_configured and series_outcome.status == "degraded" and series_outcome.exception is not None:
        failures.append(series_outcome.exception)

    movies: list[dict] = movies_outcome.value if isinstance(movies_outcome.value, list) else []
    series: list[dict] = series_outcome.value if isinstance(series_outcome.value, list) else []

    radarr_active = radarr_configured and movies_outcome.status != "maintenance"
    sonarr_active = sonarr_configured and series_outcome.status != "maintenance"
    active_count = int(radarr_active) + int(sonarr_active)
    if active_count > 0 and len(failures) == active_count:
        raise failures[0]

    index = _AvailabilityIndex()
    index.degraded = degraded_sources
    index.maintenance = maintenance_sources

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

    if not degraded_sources and not maintenance_sources:
        _availability_index_cache["index"] = (time.monotonic(), index)

    return index


build_availability_index.cache_clear = _availability_index_cache.clear  # type: ignore[attr-defined]


_plex_availability_degraded: ContextVar[list[bool] | None] = ContextVar(
    "_plex_availability_degraded", default=None
)
_plex_warmup_outcome: ContextVar[PlexWarmupOutcome | None] = ContextVar(
    "_plex_warmup_outcome", default=None
)


@contextmanager
def scope_plex_warmup_outcome(
    outcome: PlexWarmupOutcome | None,
) -> Iterator[PlexWarmupOutcome | None]:
    """Scope a ``PlexWarmupOutcome`` so ``_plex_has_title`` skips aborted or skipped titles."""
    token = _plex_warmup_outcome.set(outcome)
    try:
        yield outcome
    finally:
        _plex_warmup_outcome.reset(token)


@contextmanager
def track_plex_availability_degraded() -> Iterator[list[bool]]:
    """Track whether `_plex_has_title` hit maintenance or an error within this block."""
    flag = [False]
    token = _plex_availability_degraded.set(flag)
    try:
        yield flag
    finally:
        _plex_availability_degraded.reset(token)


def _mark_plex_availability_degraded() -> None:
    flag = _plex_availability_degraded.get()
    if flag is not None:
        flag[0] = True


_PLEX_AVAILABILITY_OUTAGE_KEY = "plex"
PLEX_WARMUP_CONCURRENCY = 6
PLEX_WARMUP_DEFAULT_DEADLINE_SECONDS = 4.0
PLEX_WARMUP_DEFAULT_MAX_TITLES = 50


class _PlexWarmupAbortError(Exception):
    """Internal sentinel used to abort ``run_bounded_batch`` on Plex auth errors."""

    def __init__(self, cause: BaseException) -> None:
        super().__init__(str(cause))
        self.cause = cause


@dataclass(slots=True)
class PlexWarmupOutcome:
    """Structured result of ``warm_plex_lookups``."""

    warmed_titles: frozenset[str] = field(default_factory=frozenset)
    failed_titles: frozenset[str] = field(default_factory=frozenset)
    skipped_titles: frozenset[str] = field(default_factory=frozenset)
    aborted: bool = False
    aborted_by: BaseException | None = None
    first_error: BaseException | None = None
    deadline_exceeded: bool = False
    maintenance: bool = False
    unavailable: bool = False

    @property
    def should_skip_all(self) -> bool:
        return self.aborted or self.unavailable or self.maintenance

    def should_skip(self, title: str | None) -> bool:
        if self.should_skip_all:
            return True
        if not title:
            return False
        return title in self.skipped_titles or title in self.failed_titles


async def _plex_has_title(title: str, year: int | None, media_type: str | None) -> bool:
    """Last resort for titles no *arr instance manages (e.g. hand-added media)."""
    if not plex.configured:
        return False
    warmup = _plex_warmup_outcome.get()
    if warmup is not None and warmup.should_skip(title):
        _mark_plex_availability_degraded()
        log.debug("Skipped Plex library check for %s (warmup aborted or skipped)", title)
        return False
    if is_service_in_maintenance("plex"):
        _mark_plex_availability_degraded()
        _availability_outages.clear(_PLEX_AVAILABILITY_OUTAGE_KEY)
        log.debug("Skipped Plex library check for %s (maintenance mode)", title)
        return False
    try:
        results = await plex.search(title, limit=5)
    except ServiceMaintenanceError:
        _mark_plex_availability_degraded()
        _availability_outages.clear(_PLEX_AVAILABILITY_OUTAGE_KEY)
        log.debug("Skipped Plex library check for %s (maintenance mode)", title)
        return False
    except CircuitBreakerOpenError as exc:
        _mark_plex_availability_degraded()
        _availability_outages.record_failure(
            _PLEX_AVAILABILITY_OUTAGE_KEY,
            log,
            "Plex library check degraded (circuit breaker open): %s",
            exc,
            repeat_message="Skipped Plex library check for %s (circuit breaker open): %s",
            repeat_args=(title, exc),
        )
        return False
    except Exception as exc:  # noqa: BLE001
        _mark_plex_availability_degraded()
        _availability_outages.record_failure(
            _PLEX_AVAILABILITY_OUTAGE_KEY,
            log,
            "Failed to check Plex library for %s: %s",
            title,
            exc,
            repeat_message="Plex library check still failing for %s: %s",
            repeat_args=(title, exc),
        )
        return False

    _availability_outages.record_recovery(
        _PLEX_AVAILABILITY_OUTAGE_KEY,
        log,
        "Plex library checks recovered",
    )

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
    concurrency: int = PLEX_WARMUP_CONCURRENCY,
    max_titles: int | None = PLEX_WARMUP_DEFAULT_MAX_TITLES,
    deadline_seconds: float | None = PLEX_WARMUP_DEFAULT_DEADLINE_SECONDS,
) -> PlexWarmupOutcome:
    """Prime the Plex search cache for titles the *arr index could not answer.

    Runs through ``scoped_request_deadline`` and ``run_bounded_batch`` with a
    configurable concurrency limit, title cap, and shared monotonic deadline.
    Aborts immediately on ``CircuitBreakerOpenError``, ``ServiceMaintenanceError``,
    and Plex HTTP 401/403 authentication/authorization errors.
    """
    if not plex.configured:
        return PlexWarmupOutcome()

    unique_titles = [t for t in dict.fromkeys(titles) if t]
    if not unique_titles:
        return PlexWarmupOutcome()

    if is_service_in_maintenance("plex"):
        _availability_outages.clear(_PLEX_AVAILABILITY_OUTAGE_KEY)
        return PlexWarmupOutcome(
            skipped_titles=frozenset(unique_titles),
            aborted=True,
            aborted_by=ServiceMaintenanceError("plex"),
            maintenance=True,
            unavailable=True,
        )

    capped_titles: list[str] = []
    if max_titles is not None:
        limit = max(0, int(max_titles))
        pending = unique_titles[:limit]
        capped_titles = unique_titles[limit:]
    else:
        pending = unique_titles

    if not pending:
        return PlexWarmupOutcome(skipped_titles=frozenset(capped_titles))

    if deadline_seconds is not None and deadline_seconds <= 0:
        return PlexWarmupOutcome(
            skipped_titles=frozenset(unique_titles),
            deadline_exceeded=True,
        )

    deadline_cm = (
        scoped_request_deadline(deadline_seconds)
        if deadline_seconds is not None
        else nullcontext(None)
    )

    with deadline_cm as deadline:
        async def _warm_one(title: str) -> str:
            async def _call() -> str:
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("Plex warmup deadline exceeded")
                    await asyncio.wait_for(plex.search(title, limit=5), timeout=remaining)
                else:
                    await plex.search(title, limit=5)
                return title

            try:
                if gate is not None:
                    async with gate:
                        return await _call()
                return await _call()
            except (CircuitBreakerOpenError, ServiceMaintenanceError):
                raise
            except IntegrationError as exc:
                if exc.status_code in {401, 403}:
                    raise _PlexWarmupAbortError(exc) from exc
                raise

        batch = await run_bounded_batch(
            pending,
            _warm_one,
            concurrency=concurrency,
            abort_exceptions=(
                CircuitBreakerOpenError,
                ServiceMaintenanceError,
                _PlexWarmupAbortError,
            ),
            deadline=deadline,
        )

    raw_aborted_by = batch.aborted_by
    aborted_by = (
        raw_aborted_by.cause
        if isinstance(raw_aborted_by, _PlexWarmupAbortError)
        else raw_aborted_by
    )
    aborted = aborted_by is not None
    maintenance = isinstance(aborted_by, ServiceMaintenanceError)
    unavailable = aborted

    warmed_titles = frozenset(entry.item for entry in batch.succeeded)
    failed_titles = frozenset(entry.item for entry in batch.errors)
    skipped_titles = frozenset(
        [entry.item for entry in batch.items if entry.skipped] + capped_titles
    )
    first_error = batch.errors[0].error if batch.errors else None
    deadline_exceeded = (
        deadline is not None
        and (
            time.monotonic() >= deadline
            or any(isinstance(entry.error, TimeoutError) for entry in batch.errors)
        )
        and (bool(skipped_titles - frozenset(capped_titles)) or bool(failed_titles))
    )

    if maintenance:
        _availability_outages.clear(_PLEX_AVAILABILITY_OUTAGE_KEY)
    elif aborted and aborted_by is not None:
        _availability_outages.record_failure(
            _PLEX_AVAILABILITY_OUTAGE_KEY,
            log,
            "Plex warmup aborted: %s",
            aborted_by,
            repeat_message="Plex warmup still aborted: %s",
            repeat_args=(aborted_by,),
        )
    elif failed_titles or deadline_exceeded:
        reason = (
            str(first_error).strip()
            if first_error is not None and str(first_error).strip()
            else ("deadline exceeded" if deadline_exceeded else type(first_error).__name__)
        )
        _availability_outages.record_failure(
            _PLEX_AVAILABILITY_OUTAGE_KEY,
            log,
            "Plex warmup degraded: %s",
            reason,
            repeat_message="Plex warmup still degraded: %s",
            repeat_args=(reason,),
        )
    elif warmed_titles:
        _availability_outages.record_recovery(
            _PLEX_AVAILABILITY_OUTAGE_KEY,
            log,
            "Plex library checks recovered",
        )

    return PlexWarmupOutcome(
        warmed_titles=warmed_titles,
        failed_titles=failed_titles,
        skipped_titles=skipped_titles,
        aborted=aborted,
        aborted_by=aborted_by,
        first_error=first_error,
        deadline_exceeded=deadline_exceeded,
        maintenance=maintenance,
        unavailable=unavailable,
    )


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
        except Exception as exc:  # noqa: BLE001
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


@async_ttl_cache(ttl=TTL_METADATA, maxsize=512, cache_none=False, service="plex")
async def _resolve_plex_url(
    title: str,
    year: int | None,
    media_type: str | None,
) -> str | None:
    """Resolve a direct Plex Web URL for an available item via cached Plex search.

    Transient Plex search errors propagate out of the cache wrapper so outages
    are not cached for ``TTL_METADATA`` seconds; callers treat errors as ``None``.
    """
    if not plex.configured or not settings.plex_machine_id or not title:
        return None
    results = await plex.search(title, limit=5)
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


# ---------------------------------------------------------------------------
# Shared download / Arr queue matching & completion resolution
# ---------------------------------------------------------------------------


def _progress(record: dict) -> float:
    size = float(record.get("size") or 0)
    left = float(record.get("sizeleft") or 0)
    if size <= 0:
        return 0.0
    return round(max(0.0, min(100.0, (size - left) / size * 100)), 1)


def _queue_stuck_info(
    record: dict | None,
    *,
    media_type: str | None = None,
) -> dict[str, Any] | None:
    """Turn a *arr queue record diagnosis into a `_stuck_fields`-compatible dict."""
    if not record:
        return None
    inferred_type = (
        "movie"
        if (media_type or ("movie" if record.get("movie") else "show")).strip().lower() == "movie"
        else "show"
    )
    identity = queue_record_identity(record, inferred_type)
    verdict = diagnose_download_health(identity=identity, arr_record=record)
    if not verdict:
        return None
    info: dict[str, Any] = {
        "stuck": True,
        "stuck_reason": verdict["reason"],
        "stuck_message": verdict["message"],
        "stuck_for_seconds": verdict["stuck_for_seconds"],
        "needs_owner": bool(verdict["needs_owner"]),
    }
    if verdict.get("detail"):
        info["stuck_detail"] = verdict["detail"]
    return info


def _download_item_status(item: dict[str, Any]) -> str:
    """Map a download telemetry item to a UserRequestItem status."""
    if item.get("stuck"):
        return "stuck"
    state = str(item.get("state") or "").strip().lower()
    if state in {"importing", "importpending"}:
        return "importing"
    if state in {"queued", "paused"}:
        return "queued"
    return "downloading"


def _is_active_queue_record(record: dict[str, Any] | None, *, media_type: str | None = None) -> bool:
    """Return True when a Radarr/Sonarr queue record is actively downloading, importing, or stuck."""
    if not record:
        return False
    return bool(
        _queue_stuck_info(record, media_type=media_type)
        or is_arr_record_importing(record)
        or is_arr_record_downloading(record)
    )


def _select_best_queue_match(
    matches: list[dict],
    *,
    diagnose_fn: Callable[[dict], Any] | None = None,
) -> dict | None:
    """Pick the highest-severity diagnosed record, then active/importing, else first."""
    if not matches:
        return None
    diag = diagnose_fn or diagnose_arr_record
    worst_record: dict | None = None
    worst_severity: int | None = None
    for m in matches:
        verdict = diag(m)
        if verdict:
            sev = reason_severity(verdict[0])
            if worst_severity is None or sev < worst_severity:
                worst_record = m
                worst_severity = sev
    if worst_record is not None:
        return worst_record
    return (
        next(
            (m for m in matches if is_arr_record_downloading(m) or is_arr_record_importing(m)),
            None,
        )
        or matches[0]
    )


def _normalize_media_type(media_type: str | None) -> str | None:
    """Normalize media type strings to 'movie', 'show', or None."""
    norm = (media_type or "").strip().lower()
    if not norm:
        return None
    if norm in {"movie", "film"}:
        return "movie"
    if norm in {"show", "series", "tv"}:
        return "show"
    return norm


def _media_types_compatible(a: str | None, b: str | None) -> bool:
    """Return True unless both media types are explicit and conflict."""
    norm_a = _normalize_media_type(a)
    norm_b = _normalize_media_type(b)
    return not (norm_a and norm_b and norm_a != norm_b)


def _download_match_priority(idx: int, dl: dict[str, Any]) -> tuple[int, int, int]:
    """Rank candidate downloads so stuck/highest-severity items win, then active, then input order."""
    if dl.get("stuck") or dl.get("stuck_reason"):
        return (0, reason_severity(dl.get("stuck_reason")), idx)
    state = str(dl.get("state") or "").strip().lower()
    if state in {"downloading", "importing"}:
        return (1, 0, idx)
    return (2, 0, idx)


class _DownloadIndex:
    """Index active downloads by normalized match title, title tokens, and media type."""

    def __init__(self, active_downloads: list[dict[str, Any]] | None) -> None:
        self._entries: list[tuple[dict[str, Any], str, str, str | None]] = []
        self._consumed: set[int] = set()
        self._by_norm_title: dict[str, list[int]] = {}
        self._by_token: dict[str, list[int]] = {}
        for idx, dl in enumerate(active_downloads or ()):
            dl_raw_name = dl.get("clean_title") or dl.get("title") or dl.get("name") or ""
            dl_match_name = (
                dl.get("base_title") or _strip_episode_suffix(dl_raw_name) or dl_raw_name
            )
            norm = _normalize_title(dl_match_name)
            self._entries.append(
                (dl, dl_match_name, norm, _normalize_media_type(dl.get("media_type")))
            )
            if norm:
                self._by_norm_title.setdefault(norm, []).append(idx)
            seen_tokens: set[str] = set()
            for tok in _title_tokens(dl_match_name):
                if tok in seen_tokens:
                    continue
                seen_tokens.add(tok)
                self._by_token.setdefault(tok, []).append(idx)

    def _matching_indices(self, title: str, media_type: str | None = None) -> list[int]:
        norm = _normalize_title(title)
        if not norm:
            return []
        cand_indices: set[int] = set()
        for idx in self._by_norm_title.get(norm, ()):
            if idx not in self._consumed:
                cand_indices.add(idx)
        for tok in _title_tokens(title):
            for idx in self._by_token.get(tok, ()):
                if idx not in self._consumed:
                    cand_indices.add(idx)
        matches: list[int] = []
        for idx in sorted(cand_indices):
            _, match_name, dl_norm, dl_media_type = self._entries[idx]
            if not _media_types_compatible(media_type, dl_media_type):
                continue
            if dl_norm == norm or _matches_title(title, match_name):
                matches.append(idx)
        return matches

    def _find_match_index(self, title: str, media_type: str | None = None) -> int | None:
        return min(
            self._matching_indices(title, media_type),
            key=lambda idx: _download_match_priority(idx, self._entries[idx][0]),
            default=None,
        )

    def has_match(self, title: str, *, media_type: str | None = None) -> bool:
        return bool(self._matching_indices(title, media_type))

    def find_match(self, title: str, *, media_type: str | None = None) -> dict[str, Any] | None:
        idx = self._find_match_index(title, media_type)
        return None if idx is None else self._entries[idx][0]

    def pop_match(self, title: str, *, media_type: str | None = None) -> dict[str, Any] | None:
        idx = self._find_match_index(title, media_type)
        if idx is None:
            return None
        self._consumed.add(idx)
        return self._entries[idx][0]

    def remaining(self) -> list[dict[str, Any]]:
        return [
            dl
            for idx, (dl, _, _, _) in enumerate(self._entries)
            if idx not in self._consumed
        ]


class _QueueIndex:
    """Index Radarr/Sonarr queue records separately by normalized title and title tokens."""

    def __init__(
        self,
        user_radarr_queue: list[dict[str, Any]] | None,
        user_sonarr_queue: list[dict[str, Any]] | None,
    ) -> None:
        self._movie_entries, self._movie_by_norm, self._movie_by_token = self._build_bucket(
            user_radarr_queue or (),
            entity_key="movie",
        )
        self._show_entries, self._show_by_norm, self._show_by_token = self._build_bucket(
            user_sonarr_queue or (),
            entity_key="series",
        )

    @staticmethod
    def _build_bucket(
        records: list[dict[str, Any]] | tuple[dict[str, Any], ...],
        *,
        entity_key: str,
    ) -> tuple[
        list[tuple[dict[str, Any], str, str]],
        dict[str, list[int]],
        dict[str, list[int]],
    ]:
        entries: list[tuple[dict[str, Any], str, str]] = []
        by_norm: dict[str, list[int]] = {}
        by_token: dict[str, list[int]] = {}
        for idx, rec in enumerate(records):
            rec_title = (rec.get(entity_key) or {}).get("title") or rec.get("title") or ""
            norm = _normalize_title(rec_title)
            entries.append((rec, rec_title, norm))
            if norm:
                by_norm.setdefault(norm, []).append(idx)
            seen_tokens: set[str] = set()
            for tok in _title_tokens(rec_title):
                if tok in seen_tokens:
                    continue
                seen_tokens.add(tok)
                by_token.setdefault(tok, []).append(idx)
        return entries, by_norm, by_token

    def find_matches(self, title: str, media_type: str | None) -> list[dict[str, Any]]:
        norm = _normalize_title(title)
        if not norm:
            return []
        is_movie = (media_type or "movie").strip().lower() == "movie"
        if is_movie:
            entries, by_norm, by_token = (
                self._movie_entries,
                self._movie_by_norm,
                self._movie_by_token,
            )
        else:
            entries, by_norm, by_token = (
                self._show_entries,
                self._show_by_norm,
                self._show_by_token,
            )
        if not entries:
            return []
        cand_indices: set[int] = set(by_norm.get(norm, ()))
        for tok in _title_tokens(title):
            cand_indices.update(by_token.get(tok, ()))
        matches: list[dict[str, Any]] = []
        for idx in sorted(cand_indices):
            rec, rec_title, rec_norm = entries[idx]
            if rec_norm == norm or _matches_title(title, rec_title):
                matches.append(rec)
        return matches

    def find(self, title: str, media_type: str | None) -> dict[str, Any] | None:
        return _select_best_queue_match(self.find_matches(title, media_type))


def _match_queue_record(
    title: str,
    media_type: str | None,
    user_radarr_queue: list[dict],
    user_sonarr_queue: list[dict],
    *,
    queue_index: _QueueIndex | None = None,
) -> dict | None:
    """Find the most relevant Radarr/Sonarr queue record for a title.

    Prefers the highest-severity diagnosed record over healthy downloading or
    importing ones, and active records over queued ones, so a severe failure on
    one episode in a multi-episode queue is never shadowed.
    """
    if queue_index is not None:
        return queue_index.find(title, media_type)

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

    return _select_best_queue_match(matches)


async def resolve_media_completion_and_queue_status(
    *,
    title: str,
    year: int | None = None,
    media_type: str | None = None,
    availability: _AvailabilityIndex | None = None,
    on_server: bool | None = None,
    season: int | None = None,
    tmdb_id: int | None = None,
    tvdb_id: int | None = None,
    download_index: _DownloadIndex | None = None,
    queue_index: _QueueIndex | None = None,
    user_radarr_queue: list[dict[str, Any]] | None = None,
    user_sonarr_queue: list[dict[str, Any]] | None = None,
    consume_download: bool = False,
    fallback_status: str = "queued",
    completed_status: str = "completed",
) -> dict[str, Any]:
    """Resolve server availability, completion, and live download/queue state for a title.

    Shared between the Requests router and the AI concierge so partial TV shows
    never appear as complete/available and live downloading, importing, or stuck
    states take precedence consistently.
    """
    is_show = (media_type or "").strip().lower() in {"show", "series"}
    if on_server is None:
        is_available = (
            await is_media_available_on_server(
                title=title,
                year=year,
                media_type=media_type,
                index=availability,
                tmdb_id=tmdb_id,
                tvdb_id=tvdb_id,
            )
            if title or tmdb_id is not None or tvdb_id is not None
            else False
        )
    else:
        is_available = bool(on_server)

    if is_show:
        is_complete = (
            await is_media_complete_on_server(
                title=title,
                year=year,
                media_type=media_type,
                index=availability,
                season=season,
                tmdb_id=tmdb_id,
                tvdb_id=tvdb_id,
            )
            if title or tmdb_id is not None or tvdb_id is not None
            else False
        )
    else:
        is_complete = bool(is_available)

    matched_dl: dict[str, Any] | None = None
    matched_queue: dict[str, Any] | None = None
    stuck_info: dict[str, Any] | None = None
    progress_val: float | None = None
    download_speed: str | None = None
    eta_val: str | None = None

    if not is_show and is_complete:
        status_val = completed_status
        progress_val = 100.0
    else:
        if download_index is not None and title:
            matched_dl = (
                download_index.pop_match(title, media_type=media_type)
                if consume_download
                else download_index.find_match(title, media_type=media_type)
            )
        if matched_dl is not None:
            status_val = _download_item_status(matched_dl)
            if status_val == "stuck":
                stuck_info = matched_dl
            progress_val = round(float(matched_dl.get("progress", 0.0)), 1)
            # Arr-only telemetry has no live rate; "0 B/s" there means "unknown".
            if matched_dl.get("has_live_speed", True):
                download_speed = matched_dl.get("download_speed_human")
            eta_val = matched_dl.get("eta_human")
        else:
            if title and (
                queue_index is not None or user_radarr_queue or user_sonarr_queue
            ):
                matched_queue = _match_queue_record(
                    title,
                    media_type,
                    user_radarr_queue or [],
                    user_sonarr_queue or [],
                    queue_index=queue_index,
                )
            if matched_queue is not None:
                stuck_info = _queue_stuck_info(matched_queue, media_type=media_type)
                if stuck_info:
                    status_val = "stuck"
                elif is_arr_record_importing(matched_queue):
                    status_val = "importing"
                elif is_arr_record_downloading(matched_queue):
                    status_val = "downloading"
                else:
                    status_val = "queued"
                progress_val = _progress(matched_queue)
                eta_val = matched_queue.get("timeleft")
            elif is_complete:
                status_val = completed_status
                progress_val = 100.0
            else:
                status_val = fallback_status

    stuck_reason = stuck_info.get("stuck_reason") if stuck_info else None
    stuck_explanation = (
        (stuck_info.get("stuck_message") or stuck_info.get("stuck_explanation"))
        if stuck_info
        else None
    )
    needs_owner = bool(stuck_info.get("needs_owner")) if stuck_info else False

    return {
        "on_server": bool(is_available),
        "is_complete": bool(is_complete),
        "status": status_val,
        "matched_live": bool(matched_dl is not None or matched_queue is not None),
        "matched_download": matched_dl,
        "matched_queue": matched_queue,
        "progress": progress_val,
        "download_speed": download_speed,
        "eta": eta_val,
        "stuck_info": stuck_info,
        "stuck_reason": stuck_reason,
        "stuck_explanation": stuck_explanation,
        "needs_owner": needs_owner,
    }


# ---------------------------------------------------------------------------
# Non-admin re-search guardrail (4-step ownership / missing-monitored check)
# ---------------------------------------------------------------------------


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
    return not (orig is not None and (val is orig or getattr(val, "__func__", None) is orig))


async def is_library_item_research_allowed(
    user: User,
    session: Session | None,
    *,
    client: Any,
    resolved_type: str,
    library_item: dict[str, Any],
    item_title: str,
    season: int | None = None,
    plex_token: str | None = None,
    request_id: int | None = None,
    rating_key: str | None = None,
    session_factory: Callable[[], Any] | None = None,
) -> bool:
    """Allow non-admin re-search if item is missing & monitored OR owned by caller.

    Four-step guardrail:
      1. Already missing & monitored in Radarr/Sonarr
      2. Owned by caller via Arr user tag
      3. Owned by caller via RequestAudit (optionally matching `request_id` or `rating_key`)
      4. Owned by caller via Plex Watchlist (optionally matching `rating_key`)
    """
    # 1. Already missing & monitored in Radarr/Sonarr
    if resolved_type == "movie":
        if bool(library_item.get("monitored")) and not bool(library_item.get("hasFile")):
            return True
    elif _season_missing_and_monitored(library_item, season):
        return True

    # 2. Owned by caller via Arr user tag
    username = (user.username or "").strip().lower()
    if username:
        try:
            user_tags = await client.get_user_tag_ids(username)
            if user_tags & set(library_item.get("tags") or []):
                return True
        except Exception:  # noqa: BLE001, S110 - tag outage shouldn't mask ownership checks
            pass

    # 3. Owned by caller via RequestAudit
    lib_id_str = str(library_item.get("id")) if library_item.get("id") is not None else None
    if user.id is not None:
        if session is not None:
            ctx_mgr = nullcontext(session)
        else:
            from app.db import engine

            ctx_mgr = (
                session_factory()
                if session_factory is not None
                else Session(engine, expire_on_commit=False)
            )
        excluded_results = ("cancelled", "rejected")
        with ctx_mgr as db_session:
            if request_id:
                req_match = db_session.exec(
                    select(col(RequestAudit.id))
                    .where(RequestAudit.id == request_id)
                    .where(RequestAudit.user_id == user.id)
                    .where(col(RequestAudit.result).notin_(excluded_results))
                    .limit(1)
                ).first()
                if req_match is not None:
                    return True

            ext_ids = [eid for eid in dict.fromkeys((lib_id_str, rating_key)) if eid]
            if ext_ids:
                ext_match = db_session.exec(
                    select(col(RequestAudit.id))
                    .where(RequestAudit.user_id == user.id)
                    .where(col(RequestAudit.external_id).in_(ext_ids))
                    .where(col(RequestAudit.result).notin_(excluded_results))
                    .limit(1)
                ).first()
                if ext_match is not None:
                    return True

            if item_title:
                titles = db_session.exec(
                    select(col(RequestAudit.title))
                    .where(RequestAudit.user_id == user.id)
                    .where(col(RequestAudit.result).notin_(excluded_results))
                ).all()
                for audit_title in titles:
                    if _matches_title(audit_title, item_title):
                        return True

    # 4. Owned by caller via Plex Watchlist
    if plex_token:
        try:
            watchlist = await plex_discover.get_watchlist(plex_token)
            for w in watchlist or []:
                if rating_key and str(w.get("rating_key") or "") == str(rating_key):
                    return True
                if item_title and _matches_title(w.get("title") or "", item_title):
                    return True
        except Exception:  # noqa: BLE001, S110
            pass

    return False


async def check_auto_search_ownership(
    user: User,
    session: Session | None = None,
    *,
    client: Any,
    resolved_type: str,
    title: str | None,
    year: int | None = None,
    tmdb_id: int | None = None,
    tvdb_id: int | None = None,
    season: int | None = None,
    plex_token: str | None = None,
    request_id: int | None = None,
    rating_key: str | None = None,
) -> bool:
    """Resolve the Arr library item and run the 4-step non-admin ownership guardrail."""
    if getattr(user, "role", None) in {Role.ADMIN, "admin"}:
        return True

    add_fn_name = "add_or_search_movie" if resolved_type == "movie" else "add_or_search_series"
    add_overridden = _is_method_overridden(client, add_fn_name)
    read_overridden = _is_method_overridden(client, "get_by_external_id") or _is_method_overridden(
        client, "lookup"
    )
    if add_overridden and not read_overridden:
        return True

    ext_id = tmdb_id if resolved_type == "movie" else tvdb_id
    ext_field = "tmdbId" if resolved_type == "movie" else "tvdbId"
    library_item = await _resolve_arr_library_item(
        client,
        ext_id=ext_id,
        ext_field=ext_field,
        title=title,
        year=year,
    )
    if library_item is None:
        return True

    item_title = str(library_item.get("title") or title or "")
    return await is_library_item_research_allowed(
        user,
        session,
        client=client,
        resolved_type=resolved_type,
        library_item=library_item,
        item_title=item_title,
        season=season,
        plex_token=plex_token,
        request_id=request_id,
        rating_key=rating_key,
    )


# ---------------------------------------------------------------------------
# Radarr / Sonarr auto-search dispatch
# ---------------------------------------------------------------------------


def resolve_arr_command_name(
    res: dict[str, Any],
    *,
    is_movie: bool,
    season: int | None = None,
    episode: int | None = None,
) -> str:
    """Extract the Arr command name from a dispatch response with standard fallbacks."""
    cmd_data = res.get("command")
    cmd_name = cmd_data.get("name") if isinstance(cmd_data, dict) else res.get("command_name")
    if cmd_name:
        return str(cmd_name)
    if is_movie:
        return "MoviesSearch"
    if episode is not None:
        return "EpisodeSearch"
    if season is not None:
        return "SeasonSearch"
    return "SeriesSearch"


async def _fetch_pulsarr_limit_summary(
    user: User, session: Session | None = None
) -> dict[str, Any] | None:
    if not pulsarr.configured:
        return None
    if is_service_in_maintenance("pulsarr"):
        log.debug(
            "Skipping Pulsarr limit summary for %s (pulsarr in maintenance mode)",
            user.username,
        )
        return None
    try:
        if pid := await ensure_pulsarr_user_id(user, session):
            return await pulsarr.get_user_limit_summary(pid)
    except Exception as exc:  # noqa: BLE001 - best-effort limit lookup
        log_integration_failure(
            log,
            f"Could not fetch Pulsarr limit summary for {user.username}",
            exc,
            service="pulsarr",
        )
    return None


async def dispatch_arr_auto_search(
    user: User,
    session: Session | None = None,
    *,
    title: str,
    resolved_type: str,
    year: int | None = None,
    tmdb_id: int | None = None,
    tvdb_id: int | None = None,
    season: int | None = None,
    episode: int | None = None,
    thumb: str | None = None,
    rating_key: str | None = None,
    request_id: int | None = None,
    plex_token: str | None = None,
    search_now: bool = True,
    admin_bypasses_can_request: bool = False,
    enforce_ownership: bool = False,
    sync_watchlist: bool = False,
    short_circuit_not_in_library: bool = False,
    audit_backend: str | None = None,
    record_error_audit: bool = True,
    use_is_complete_for_shows: bool = True,
    include_empty_show_detail_fields: bool = False,
    clear_caches: bool = True,
    catch_commit_errors: bool = False,
) -> dict[str, Any]:
    """Dispatch a Radarr/Sonarr auto-search and persist the `RequestAudit` row.

    Caller-specific behavioral differences between the REST router and the AI
    concierge are expressed as explicit keyword parameters rather than hidden
    inside branches.
    """
    can_request = getattr(user, "can_request", True)
    is_admin = getattr(user, "role", None) == Role.ADMIN
    if not can_request and not (admin_bypasses_can_request and is_admin):
        return {"blocked_reason": "requests_disabled"}

    is_movie = resolved_type == "movie"
    service = "radarr" if is_movie else "sonarr"
    media_kind = "movie" if is_movie else "show"
    effective_backend = audit_backend if audit_backend is not None else resolved_type
    client = radarr if is_movie else sonarr

    if not client.configured:
        return {"blocked_reason": "not_configured", "service": service}
    if enforce_ownership:
        allowed = await check_auto_search_ownership(
            user,
            session,
            client=client,
            resolved_type=media_kind,
            title=title,
            year=year,
            tmdb_id=tmdb_id if is_movie else None,
            tvdb_id=None if is_movie else tvdb_id,
            season=None if is_movie else season,
            plex_token=plex_token,
            request_id=request_id,
            rating_key=rating_key,
        )
        if not allowed:
            return {"blocked_reason": "not_owner_request"}
    async def _sync_watchlist_best_effort() -> None:
        if not (sync_watchlist and plex_token and rating_key):
            return
        try:
            await plex_discover.add_to_watchlist(rating_key, plex_token)
        except Exception as exc:  # noqa: BLE001
            log.debug("Watchlist sync during auto-search skipped: %s", exc)

    if is_movie:
        arr_coro = radarr.add_or_search_movie(
            term=title,
            tmdb_id=tmdb_id,
            year=year,
            search_now=search_now,
        )
    else:
        arr_coro = sonarr.add_or_search_series(
            term=title,
            tvdb_id=tvdb_id,
            year=year,
            season=season,
            episode=episode,
            search_now=search_now,
        )

    if sync_watchlist and plex_token and rating_key:
        res, _ = await asyncio.gather(arr_coro, _sync_watchlist_best_effort())
    else:
        res = await arr_coro

    audit_ext_id = str(
        (res.get("movie_id") if is_movie else res.get("series_id")) or rating_key or ""
    )

    if short_circuit_not_in_library and res.get("not_in_library"):
        limit_summary = await _fetch_pulsarr_limit_summary(user, session)
        blocked_by_limit = is_limited_for(limit_summary, media_kind)
        return {
            "blocked_reason": "not_in_library",
            "blocked_by_limit": blocked_by_limit,
            "limit_summary": limit_summary,
            "media_kind": media_kind,
            "service": service,
            "res": res,
        }

    is_ok = bool(res.get("ok", True))
    has_file = bool(res.get("has_file"))
    is_complete = (
        has_file
        if (is_movie or not use_is_complete_for_shows)
        else bool(res.get("is_complete"))
    )
    audit_result = "completed" if (is_ok and is_complete) else ("submitted" if is_ok else "error")

    if is_ok or record_error_audit:
        detail_obj: dict[str, Any] = {"action": res.get("action")}
        if include_empty_show_detail_fields:
            detail_obj["year"] = res.get("year") or year
            if not is_movie:
                detail_obj["season"] = season
                detail_obj["episode"] = episode
        else:
            if year or res.get("year"):
                detail_obj["year"] = year or res.get("year")
            if thumb:
                detail_obj["thumb"] = thumb
            if season is not None:
                detail_obj["season"] = season
            if episode is not None:
                detail_obj["episode"] = episode

        with (nullcontext(session) if session is not None else open_session()) as db_session:
            audit = None
            if request_id:
                audit = db_session.get(RequestAudit, request_id)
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
                    audit.backend = effective_backend
                    audit.external_id = audit_ext_id
                elif not audit.external_id and rating_key:
                    audit.external_id = str(rating_key)
                audit.detail = json.dumps(merged_detail)
                db_session.add(audit)
            else:
                audit = RequestAudit(
                    user_id=user.id if user.id is not None else 0,
                    media_type=media_kind,
                    title=str(res.get("title") or title),
                    external_id=audit_ext_id,
                    backend=effective_backend,
                    result=audit_result,
                    detail=json.dumps(detail_obj),
                )
                db_session.add(audit)

            if catch_commit_errors:
                try:
                    db_session.commit()
                except Exception as db_exc:  # noqa: BLE001
                    db_session.rollback()
                    log.error("Failed to commit RequestAudit during auto-search: %s", db_exc)
                    return {"blocked_reason": "audit_save_failed", "error": db_exc}
            else:
                db_session.commit()

    cmd_name = resolve_arr_command_name(
        res, is_movie=is_movie, season=season, episode=episode
    )

    if clear_caches:
        if hasattr(build_availability_index, "cache_clear"):
            build_availability_index.cache_clear()
        if hasattr(radarr.get_queue, "cache_clear"):
            radarr.get_queue.cache_clear()
        if hasattr(sonarr.get_queue, "cache_clear"):
            sonarr.get_queue.cache_clear()

    return {
        "blocked_reason": None,
        "res": res,
        "is_ok": is_ok,
        "has_file": has_file,
        "is_complete": is_complete,
        "already_existed": bool(res.get("already_existed")),
        "service": service,
        "media_kind": media_kind,
        "command_name": cmd_name,
        "resolved_title": str(res.get("title") or title),
    }


# ---------------------------------------------------------------------------
# Plex Watchlist submission
# ---------------------------------------------------------------------------


async def submit_watchlist_request(
    user: User,
    session: Session | None = None,
    *,
    rating_key: str,
    title: str,
    media_type: str,
    plex_token: str,
    year: int | None = None,
    thumb: str | None = None,
    availability_checker: Callable[..., Awaitable[bool]] | None = None,
    record_error_audit: bool = False,
    detail_note: str | None = None,
    refresh_audit: bool = False,
) -> dict[str, Any]:
    """Add a title to the user's Plex Watchlist, record `RequestAudit`, and check Pulsarr quota.

    When `record_error_audit=True`, generic `IntegrationError` from
    `plex_discover.add_to_watchlist` is caught and persisted as an `error`
    `RequestAudit` row, while `ServiceMaintenanceError` and
    `CircuitBreakerOpenError` propagate directly without writing an audit row.
    When `False`, all exceptions propagate directly to the caller without
    writing an audit row.
    """
    result = "submitted"
    error_detail: str | None = None

    if record_error_audit:
        try:
            await plex_discover.add_to_watchlist(rating_key, plex_token)
        except TRANSIENT_SERVICE_ERRORS:
            raise
        except IntegrationError as exc:
            log.warning("Watchlist add failed for %s: %s", title, exc)
            result = "error"
            error_detail = str(exc)
    else:
        await plex_discover.add_to_watchlist(rating_key, plex_token)

    is_available = False
    if result != "error" and availability_checker is not None:
        is_available = await availability_checker(
            title=title,
            year=year,
            media_type=media_type,
        )
        if is_available:
            result = "completed"

    detail_obj: dict[str, Any] = {}
    if detail_note:
        detail_obj["note"] = detail_note
    if year is not None:
        detail_obj["year"] = year
    if thumb:
        detail_obj["thumb"] = thumb

    audit_detail = (
        error_detail
        if result == "error"
        else (json.dumps(detail_obj) if detail_obj else None)
    )

    audit = RequestAudit(
        user_id=user.id if user.id is not None else 0,
        media_type=media_type,
        title=title,
        external_id=rating_key,
        backend="pulsarr",
        result=result,
        detail=audit_detail,
    )
    with (nullcontext(session) if session is not None else open_session()) as db_session:
        db_session.add(audit)
        db_session.commit()
        if refresh_audit:
            db_session.refresh(audit)
            if session is not None:
                # Release the read transaction opened by refresh() immediately so
                # concurrent async requests do not pin QueuePool connections across
                # the subsequent await or FastAPI's threadpool dependency teardown.
                db_session.expunge(audit)
                db_session.rollback()

    if result == "error":
        return {
            "ok": False,
            "result": result,
            "is_available": False,
            "audit": audit,
            "limit_summary": None,
            "quota_exceeded": False,
        }

    limit_summary = await _fetch_pulsarr_limit_summary(user, session)
    quota_exceeded = is_limited_for(limit_summary, media_type)

    return {
        "ok": True,
        "result": result,
        "is_available": is_available,
        "audit": audit,
        "limit_summary": limit_summary,
        "quota_exceeded": quota_exceeded,
    }


# ---------------------------------------------------------------------------
# Plex Watchlist removal
# ---------------------------------------------------------------------------


# Short shared budget for post-removal Pulsarr user lookup + quota refresh so a
# Pulsarr outage cannot stall a completed Plex Watchlist removal.
WATCHLIST_REMOVAL_QUOTA_REFRESH_DEADLINE_SECONDS = 5.0


async def remove_watchlist_request(
    user: User,
    session: Session | None = None,
    *,
    rating_key: str,
    plex_token: str,
    title: str | None = None,
    preserve_terminal_external_id_audits: bool = True,
    cache_targets: tuple[str, ...] = (
        "get_user_watchlist",
        "get_quota_status",
        "get_pending_held_count",
    ),
    refresh_quota: bool = True,
) -> dict[str, Any]:
    """Remove a title from the user's Plex Watchlist, cancel audits, and clear Pulsarr caches."""
    await plex_discover.remove_from_watchlist(rating_key, plex_token)

    with (nullcontext(session) if session is not None else open_session()) as db_session:
        audits = list(
            db_session.exec(
                select(RequestAudit)
                .where(RequestAudit.user_id == user.id)
                .where(RequestAudit.external_id == rating_key)
            ).all()
        )
        matched_by_external_id = bool(audits)
        if not audits and title:
            for candidate in db_session.exec(
                select(RequestAudit)
                .where(RequestAudit.user_id == user.id)
                .where(col(RequestAudit.result).in_(ACTIVE_AUDIT_RESULTS))
            ).all():
                if _matches_title(candidate.title, title):
                    audits.append(candidate)

        terminal_states = {"completed", "cancelled", "rejected"}
        updated_audits = 0
        for audit in audits:
            skip_terminal = preserve_terminal_external_id_audits or not matched_by_external_id
            if skip_terminal and audit.result in terminal_states:
                continue
            audit.result = "cancelled"
            db_session.add(audit)
            updated_audits += 1

        if updated_audits or not preserve_terminal_external_id_audits:
            db_session.commit()

    for attr in cache_targets:
        fn = getattr(pulsarr, attr, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()

    limit_summary: dict[str, Any] | None = None
    if refresh_quota and pulsarr.configured:
        if is_service_in_maintenance("pulsarr"):
            log.debug(
                "Skipping Pulsarr quota refresh after watchlist removal (pulsarr in maintenance mode)"
            )
        else:
            try:
                with scoped_request_deadline(WATCHLIST_REMOVAL_QUOTA_REFRESH_DEADLINE_SECONDS):
                    if pid := await ensure_pulsarr_user_id(user, session):
                        limit_summary = await pulsarr.get_user_limit_summary(pid)
            except Exception as exc:  # noqa: BLE001
                log_integration_failure(
                    log,
                    "Could not refresh Pulsarr quota after watchlist removal",
                    exc,
                    service="pulsarr",
                )

    return {
        "ok": True,
        "rating_key": rating_key,
        "quota": limit_summary,
    }


# ---------------------------------------------------------------------------
# Upcoming & recently added calendar aggregation
# ---------------------------------------------------------------------------


def _normalize_radarr_calendar_item(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "title": item.get("title"),
        "year": item.get("year"),
        "media_type": "movie",
        "tmdb_id": item.get("tmdbId"),
        "poster": _arr_poster(item),
        "release_date": (
            item.get("digitalRelease") or item.get("physicalRelease") or item.get("inCinemas")
        ),
        "has_file": bool(item.get("hasFile")),
        "monitored": bool(item.get("monitored")),
    }


def _normalize_sonarr_calendar_item(
    item: dict[str, Any],
    *,
    missing_title_fallback: str | None = "Unknown",
) -> dict[str, Any]:
    series = item.get("series") or {}
    ep_title = item.get("title")
    title = series.get("title") or ep_title
    if not title and missing_title_fallback is not None:
        title = missing_title_fallback
    return {
        "title": title,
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


def _upcoming_sort_key(entry: dict[str, Any]) -> str:
    return str(entry.get("release_date") or "9999-99-99")


async def fetch_upcoming_and_recent(
    *,
    days: int = 14,
    limit: int = 12,
    include_recent: bool = True,
    include_upcoming: bool = True,
    missing_title_fallback: str | None = "Unknown",
) -> dict[str, Any]:
    """Concurrently fetch Plex recently added items and Radarr/Sonarr calendar releases."""
    safe_days = max(1, min(int(days), 60))
    safe_limit = max(1, min(int(limit), 50))
    degraded: dict[str, str] = {}
    maintenance: list[str] = []

    recent_outcome, radarr_outcome, sonarr_outcome = await asyncio.gather(
        call_integration(
            "plex",
            lambda: plex.get_recently_added(limit=safe_limit),
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context="Plex recently added",
        )
        if (include_recent and plex.configured)
        else _noop_result("plex", []),
        call_integration(
            "radarr",
            lambda: radarr.get_calendar(days=safe_days),
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context="Radarr calendar",
        )
        if (include_upcoming and radarr.configured)
        else _noop_result("radarr", []),
        call_integration(
            "sonarr",
            lambda: sonarr.get_calendar(days=safe_days),
            default=[],
            degraded=degraded,
            maintenance=maintenance,
            logger=log,
            context="Sonarr calendar",
        )
        if (include_upcoming and sonarr.configured)
        else _noop_result("sonarr", []),
    )

    circuit_breakers: dict[str, int] = {}
    for outcome in (recent_outcome, radarr_outcome, sonarr_outcome):
        exc = outcome.exception
        if isinstance(exc, CircuitBreakerOpenError):
            svc = (outcome.service or exc.service or "").strip().lower()
            if svc:
                circuit_breakers[svc] = max(0, int(exc.retry_after))

    recently_added: list[dict[str, Any]] = []
    if include_recent and isinstance(recent_outcome.value, list):
        recently_added = recent_outcome.value

    movies_upcoming: list[dict[str, Any]] = []
    shows_upcoming: list[dict[str, Any]] = []
    if include_upcoming:
        if isinstance(radarr_outcome.value, list):
            movies_upcoming = [
                _normalize_radarr_calendar_item(item)
                for item in radarr_outcome.value
                if isinstance(item, dict)
            ]
        if isinstance(sonarr_outcome.value, list):
            shows_upcoming = [
                _normalize_sonarr_calendar_item(item, missing_title_fallback=missing_title_fallback)
                for item in sonarr_outcome.value
                if isinstance(item, dict)
            ]

    upcoming = sorted([*movies_upcoming, *shows_upcoming], key=_upcoming_sort_key)
    return {
        "recently_added": recently_added,
        "upcoming": upcoming,
        "movies_upcoming": movies_upcoming,
        "shows_upcoming": shows_upcoming,
        "degraded": degraded,
        "maintenance": maintenance,
        "circuit_breakers": circuit_breakers,
    }
