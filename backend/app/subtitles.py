"""Greek subtitles on demand.

Shared by the assistant (check_subtitles / request_subtitles / fix_subtitle_timing),
the /subtitles page and the background poller, so all three resolve titles,
group requests and describe states the same way.

The division of labour with Omnisub is strict: this module decides *what* to
ask for (a library title, a season, some episodes, a whole show; new or a
retranslation) and *who* asked; Omnisub decides *how* each episode gets a
subtitle — sidecar translation, extraction from the container, or "nothing to
translate from". The hub never guesses at that; it reports Omnisub's
per-episode state.

There is no per-user quota (owner's decision, 2026-10-31). The real limit is
Omnisub's daily model quota, so the state of each episode — its place in line,
"waiting for the daily limit, continues around 14:00" — is passed through to
the people waiting for it.

Once an episode's subtitle lands, the poller refreshes that Plex item so the
subtitle appears in the player without waiting for a scheduled library scan,
and the requester is notified once per request (or once per whole-show batch).
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import unicodedata
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, overload

from sqlmodel import Session, col, or_, select

from app.config import settings
from app.db import engine, run_db
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    call_integration,
    is_service_in_maintenance,
    sanitize_error_message,
)
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubError,
    OmnisubMaintenanceError,
    omnisub,
)
from app.integrations.plex import plex
from app.models import PushSubscription, Role, SubtitleRequest, User, ensure_utc, utcnow
from app.resilience import OutageTracker, run_adaptive_poll_loop, run_bounded_batch

log = logging.getLogger(__name__)

SUBTITLE_POLL_MAX_BACKOFF_SECONDS = 300
_SUBTITLE_REFRESH_OUTAGE_KEY = "omnisub_refresh"
_SUBTITLE_POLL_OUTAGE_KEY = "omnisub_poll"
_subtitle_outages = OutageTracker()
_last_refresh_degraded: bool = False


def _is_breaker_open_error(exc: BaseException) -> bool:
    if isinstance(exc, CircuitBreakerOpenError):
        return True
    if isinstance(exc, OmnisubError):
        return "circuit breaker open" in str(exc).lower()
    return False

# Omnisub's per-episode states that mean work is still happening.
ACTIVE_STATES = {"queued", "extracting", "translating", "paused"}
# Request-level statuses that mean work is still in flight and needs polling.
IN_PROGRESS = "in_progress"
ACTIVE_REQUEST_STATUSES = {IN_PROGRESS, "queued", "extracting", "translating", "paused"}
# Episode states that mean the episode has a Greek subtitle now.
DONE_STATES = {"completed", "complete", "available"}
ERROR_STATES = {"failed", "errored"}

LANGUAGE_NAMES = {"el": ("Greek", "Ελληνικά")}

# Omnisub's per-request episode cap when its /status cannot be read.
_DEFAULT_MAX_EPISODES = 30
# The "partly ready, waiting for the daily limit" push: at most this often.
_PROGRESS_PUSH_EVERY = timedelta(hours=20)
# Conservative concurrency bounds so remote SMB probes do not overload Omnisub or Plex.
_OMNISUB_READ_CONCURRENCY = 5
_OMNISUB_SUBMIT_CONCURRENCY = 4
_PLEX_REFRESH_CONCURRENCY = 5
_NOTIFY_PUSH_CONCURRENCY = 6


class SubtitleError(Exception):
    """A request the hub refuses before it reaches Omnisub, with a stable code."""

    def __init__(self, code: str, extra: dict | None = None):
        super().__init__(code)
        self.code = code
        self.extra = extra or {}


@contextmanager
def _session_scope(session: Session | None) -> Iterator[Session]:
    """Reuse a caller-provided Session (e.g. unit tests) or open a short-lived
    `Session(engine, expire_on_commit=False)` scoped to one synchronous DB phase."""
    if session is not None:
        yield session
        return
    with Session(engine, expire_on_commit=False) as short_session:
        yield short_session


# --------------------------------------------------------------------------
# Library resolution
# --------------------------------------------------------------------------

def _poster(record: dict) -> str | None:
    for image in record.get("images") or []:
        if image.get("coverType") == "poster":
            return image.get("remoteUrl") or image.get("url")
    return record.get("remotePoster")


def _movie_item(candidate: dict, library: dict) -> dict:
    return {
        "key": f"movie:{candidate.get('tmdbId')}",
        "media_type": "movie",
        "title": library.get("title") or candidate.get("title"),
        "year": library.get("year") or candidate.get("year"),
        "tmdb_id": candidate.get("tmdbId"),
        "tvdb_id": None,
        "has_file": bool(library.get("hasFile")),
        "poster": _poster(library) or _poster(candidate),
        "seasons": [],
    }


def _show_item(candidate: dict, library: dict) -> dict:
    seasons = []
    for entry in library.get("seasons") or []:
        number = entry.get("seasonNumber") or 0
        if number <= 0:
            continue
        stats = entry.get("statistics") or {}
        seasons.append({
            "season": number,
            "episode_file_count": stats.get("episodeFileCount") or 0,
            "episode_count": stats.get("totalEpisodeCount") or stats.get("episodeCount") or 0,
        })
    stats = library.get("statistics") or {}
    return {
        "key": f"show:{candidate.get('tvdbId')}",
        "media_type": "show",
        "title": library.get("title") or candidate.get("title"),
        "year": library.get("year") or candidate.get("year"),
        "tmdb_id": library.get("tmdbId") or candidate.get("tmdbId"),
        "tvdb_id": candidate.get("tvdbId"),
        "has_file": bool(stats.get("episodeFileCount")),
        "poster": _poster(library) or _poster(candidate),
        "seasons": sorted(seasons, key=lambda s: s["season"]),
    }


_YEAR_IN_QUERY_RE = re.compile(r"\s*[\(\[]\s*((?:19|20)\d{2})\s*[\)\]]\s*")
_NON_WORD_RE = re.compile(r"[^\w]+")


def _record_has_file(record: dict, id_field: str) -> bool:
    """Return whether a raw Radarr/Sonarr record has a downloaded file.

    Kept aligned with `_movie_item` (`hasFile`) and `_show_item`
    (`statistics.episodeFileCount`).
    """
    if id_field == "tmdbId":
        return bool(record.get("hasFile"))
    if id_field == "tvdbId":
        stats = record.get("statistics")
        return bool(stats.get("episodeFileCount")) if isinstance(stats, dict) else False
    return False


def _extract_normalized_titles(record: dict) -> tuple[str, tuple[str, ...]]:
    """Return `(primary, aliases)` normalized titles for a Radarr/Sonarr record."""
    primary = _normalise(record.get("title"))
    aliases: list[str] = []
    seen: set[str] = {primary} if primary else set()

    original = _normalise(record.get("originalTitle"))
    if original and original not in seen:
        seen.add(original)
        aliases.append(original)

    for alt in record.get("alternateTitles") or []:
        alt_title = (
            alt.get("title")
            if isinstance(alt, dict)
            else alt
            if isinstance(alt, str)
            else None
        )
        alt_norm = _normalise(alt_title)
        if alt_norm and alt_norm not in seen:
            seen.add(alt_norm)
            aliases.append(alt_norm)

    return primary, tuple(aliases)


def _local_match_rank(record: dict, wanted: str) -> int | None:
    """Return local match priority (0=exact title, 1=exact alias/original, 2=partial) or None."""
    if not wanted:
        return None
    primary, aliases = _extract_normalized_titles(record)
    if primary and primary == wanted:
        return 0
    if wanted in aliases:
        return 1
    all_names = (primary, *aliases) if primary else aliases
    if any(wanted in name or name in wanted for name in all_names):
        return 2
    return None


@dataclass(slots=True, frozen=True)
class _IndexedLibraryEntry:
    idx: int
    year: Any
    record: dict
    all_names: tuple[str, ...]


@dataclass(slots=True, frozen=True)
class _LocalLibraryIndex:
    entries: tuple[_IndexedLibraryEntry, ...]
    downloaded_by_id: dict[Any, dict]
    by_primary: dict[str, tuple[_IndexedLibraryEntry, ...]]
    by_alias: dict[str, tuple[_IndexedLibraryEntry, ...]]


# Derived search indexes keyed by id_field ("tmdbId" / "tvdbId") and validated
# against the exact list object identity returned by Radarr/Sonarr's TTL_QUERY
# cache. Callers must not mutate cached Arr list objects in place.
_local_library_index_cache: dict[str, tuple[list[dict], _LocalLibraryIndex]] = {}


def _clear_local_library_index_cache() -> None:
    _local_library_index_cache.clear()


def _build_local_library_index(id_field: str, library_rows: list[dict]) -> _LocalLibraryIndex:
    entries: list[_IndexedLibraryEntry] = []
    downloaded_by_id: dict[Any, dict] = {}
    by_primary_lists: dict[str, list[_IndexedLibraryEntry]] = defaultdict(list)
    by_alias_lists: dict[str, list[_IndexedLibraryEntry]] = defaultdict(list)

    for idx, record in enumerate(library_rows):
        if not isinstance(record, dict):
            continue
        ext_id = record.get(id_field)
        if not ext_id or not _record_has_file(record, id_field):
            continue
        downloaded_by_id[ext_id] = record
        primary, aliases = _extract_normalized_titles(record)
        all_names = (primary, *aliases) if primary else aliases
        entry = _IndexedLibraryEntry(
            idx=idx,
            year=record.get("year"),
            record=record,
            all_names=all_names,
        )
        entries.append(entry)
        if primary:
            by_primary_lists[primary].append(entry)
        for alias in aliases:
            by_alias_lists[alias].append(entry)

    return _LocalLibraryIndex(
        entries=tuple(entries),
        downloaded_by_id=downloaded_by_id,
        by_primary={k: tuple(v) for k, v in by_primary_lists.items()},
        by_alias={k: tuple(v) for k, v in by_alias_lists.items()},
    )


def _get_local_library_index(id_field: str, library_rows: list[dict]) -> _LocalLibraryIndex:
    cached = _local_library_index_cache.get(id_field)
    if cached is not None and cached[0] is library_rows:
        return cached[1]
    index = _build_local_library_index(id_field, library_rows)
    _local_library_index_cache[id_field] = (library_rows, index)
    return index


async def _fetch_local_library(client, id_field: str) -> list[dict]:
    if id_field == "tmdbId" and hasattr(client, "get_library_movies"):
        rows = await client.get_library_movies()
    elif id_field == "tvdbId" and hasattr(client, "get_library_series"):
        rows = await client.get_library_series()
    else:
        return []
    return rows if isinstance(rows, list) else []


async def _local_library_search(
    client,
    id_field: str,
    build,
    query: str,
    limit: int,
    year: int | None = None,
) -> tuple[list[dict], dict[Any, dict]]:
    """Search the cached local Arr library and index downloaded records by external ID."""
    wanted = _normalise(query)
    library_rows = await _fetch_local_library(client, id_field)
    index = _get_local_library_index(id_field, library_rows)

    if not wanted or limit <= 0:
        return [], index.downloaded_by_id

    ranked_matches: list[tuple[int, bool, int, _IndexedLibraryEntry]] = []
    matched_indices: set[int] = set()

    for entry in index.by_primary.get(wanted, ()):
        matched_indices.add(entry.idx)
        year_mismatch = (entry.year != year) if year else False
        ranked_matches.append((0, year_mismatch, entry.idx, entry))

    if len(ranked_matches) < limit:
        for entry in index.by_alias.get(wanted, ()):
            if entry.idx in matched_indices:
                continue
            matched_indices.add(entry.idx)
            year_mismatch = (entry.year != year) if year else False
            ranked_matches.append((1, year_mismatch, entry.idx, entry))

    if len(ranked_matches) < limit:
        for entry in index.entries:
            if entry.idx in matched_indices:
                continue
            if any(wanted in name or name in wanted for name in entry.all_names):
                year_mismatch = (entry.year != year) if year else False
                ranked_matches.append((2, year_mismatch, entry.idx, entry))

    if not ranked_matches:
        return [], index.downloaded_by_id

    ranked_matches.sort(key=lambda entry: (entry[0], entry[1], entry[2]))
    return (
        [build(entry[3].record, entry[3].record) for entry in ranked_matches[:limit]],
        index.downloaded_by_id,
    )


async def _external_library_fallback(
    client,
    id_field: str,
    build,
    query: str,
    limit: int,
    downloaded_by_id: dict[Any, dict],
    year: int | None = None,
) -> list[dict]:
    """Resolve external metadata lookup hits against already-fetched local library records."""
    if not downloaded_by_id or limit <= 0:
        return []
    wanted = _normalise(query)
    candidates = [
        c
        for c in (await client.lookup(query) or [])
        if isinstance(c, dict) and c.get(id_field)
    ]
    ranked_matches: list[tuple[int, bool, int, dict]] = []
    seen_ids: set[Any] = set()
    for idx, candidate in enumerate(candidates):
        ext_id = candidate[id_field]
        if ext_id in seen_ids:
            continue
        library = downloaded_by_id.get(ext_id)
        if library is None:
            continue
        seen_ids.add(ext_id)
        item = build(candidate, library)
        if not item.get("has_file"):
            continue
        exact_mismatch = 0 if (wanted and _normalise(item.get("title")) == wanted) else 1
        year_mismatch = (item.get("year") != year) if year else False
        ranked_matches.append((exact_mismatch, year_mismatch, idx, item))

    if not ranked_matches:
        return []
    ranked_matches.sort(key=lambda entry: (entry[0], entry[1], entry[2]))
    return [entry[3] for entry in ranked_matches[:limit]]


async def _library_matches(
    client,
    id_field: str,
    build,
    query: str,
    limit: int,
    year: int | None = None,
) -> list[dict]:
    local_matches, downloaded_by_id = await _local_library_search(
        client, id_field, build, query, limit, year=year
    )
    if local_matches:
        return local_matches
    return await _external_library_fallback(
        client, id_field, build, query, limit, downloaded_by_id, year=year
    )


@dataclass(slots=True)
class LibraryTitleSearchResult:
    """Structured result for subtitle library title lookups."""

    items: list[dict]
    degraded: dict[str, str]
    maintenance: list[str]
    circuit_breaker: dict[str, int] = field(default_factory=dict)


async def _call_patched_find_library_titles(
    query: str,
    media_type: str | None = None,
    year: int | None = None,
    limit: int = 4,
) -> list[dict]:
    accepts_limit = True
    try:
        params = inspect.signature(find_library_titles).parameters
        accepts_limit = "limit" in params or any(
            p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
    except (TypeError, ValueError):
        accepts_limit = True
    if accepts_limit:
        return await find_library_titles(query, media_type, year=year, limit=limit)
    return await find_library_titles(query, media_type, year)


async def find_library_titles_with_status(
    query: str,
    media_type: str | None = None,
    year: int | None = None,
    limit: int = 4,
) -> LibraryTitleSearchResult:
    """Titles matching `query` in the server's library, plus degraded/maintenance status."""
    if find_library_titles is not _default_find_library_titles:
        patched_items = await _call_patched_find_library_titles(
            query, media_type, year=year, limit=limit
        )
        return LibraryTitleSearchResult(items=patched_items, degraded={}, maintenance=[])

    if not query or not query.strip():
        return LibraryTitleSearchResult(items=[], degraded={}, maintenance=[])
    clean_query = query.strip()
    if match := _YEAR_IN_QUERY_RE.search(clean_query):
        if year is None:
            year = int(match.group(1))
        stripped = _YEAR_IN_QUERY_RE.sub(" ", clean_query).strip()
        if stripped:
            clean_query = stripped

    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    circuit_breaker: dict[str, int] = {}

    def _record_circuit_breaker(outcome: Any) -> None:
        exc = outcome.exception
        if isinstance(exc, CircuitBreakerOpenError):
            svc = (outcome.service or exc.service or "").strip().lower()
            if svc:
                retry_s = max(0, int(exc.retry_after))
                circuit_breaker[svc] = max(circuit_breaker.get(svc, 0), retry_s)

    targets: list[tuple[str, Any, str, Any, str]] = []
    if media_type in (None, "movie") and radarr.configured:
        targets.append(
            ("radarr", radarr, "tmdbId", _movie_item, "Radarr library lookup for subtitles")
        )
    if media_type in (None, "show") and sonarr.configured:
        targets.append(
            ("sonarr", sonarr, "tvdbId", _show_item, "Sonarr library lookup for subtitles")
        )

    items: list[dict] = []
    if targets:
        local_outcomes = await asyncio.gather(
            *(
                call_integration(
                    service,
                    lambda c=client, f=id_field, b=build: _local_library_search(
                        c, f, b, clean_query, limit, year=year
                    ),
                    default=([], {}),
                    degraded=degraded,
                    maintenance=maintenance,
                    logger=log,
                    context=context,
                )
                for service, client, id_field, build, context in targets
            )
        )
        fallback_targets: list[tuple[str, Any, str, Any, str, dict[Any, dict]]] = []
        for target, outcome in zip(targets, local_outcomes, strict=True):
            service, client, id_field, build, context = target
            _record_circuit_breaker(outcome)
            matches, downloaded_by_id = outcome.value
            if isinstance(matches, list):
                items.extend(matches)
            if outcome.status == "ok" and downloaded_by_id:
                fallback_targets.append(
                    (service, client, id_field, build, context, downloaded_by_id)
                )

        if not items and fallback_targets:
            fallback_outcomes = await asyncio.gather(
                *(
                    call_integration(
                        service,
                        lambda c=client, f=id_field, b=build, m=downloaded_by_id: (
                            _external_library_fallback(
                                c, f, b, clean_query, limit, m, year=year
                            )
                        ),
                        default=[],
                        degraded=degraded,
                        maintenance=maintenance,
                        logger=log,
                        context=context,
                    )
                    for service, client, id_field, build, context, downloaded_by_id in fallback_targets
                )
            )
            for outcome in fallback_outcomes:
                _record_circuit_breaker(outcome)
                if isinstance(outcome.value, list):
                    items.extend(outcome.value)

    items = [i for i in items if i["has_file"]]
    wanted_norm = _normalise(clean_query)
    items.sort(
        key=lambda i: (
            _normalise(i.get("title")) != wanted_norm,
            (i.get("year") != year) if year else False,
        )
    )
    return LibraryTitleSearchResult(
        items=items,
        degraded=degraded,
        maintenance=maintenance,
        circuit_breaker=circuit_breaker,
    )


async def find_library_titles(
    query: str,
    media_type: str | None = None,
    year: int | None = None,
    limit: int = 4,
) -> list[dict]:
    """Titles matching `query` that are actually in the server's library.

    Subtitles can only be made for something the server has, so candidates the
    metadata search knows about but the library lacks are dropped here rather
    than offered and then refused.
    """
    result = await find_library_titles_with_status(query, media_type, year=year, limit=limit)
    return result.items


_default_find_library_titles = find_library_titles


def omnisub_query(item: dict) -> dict:
    return {
        "media_type": "movie" if item.get("media_type") == "movie" else "series",
        "tmdb_id": item.get("tmdb_id"),
        "tvdb_id": item.get("tvdb_id"),
        "title": item.get("title"),
        "year": item.get("year"),
    }


async def lookup(item: dict, season: int | None = None, episodes: list[int] | None = None) -> dict:
    return await omnisub.lookup({
        **omnisub_query(item),
        "season": season,
        "episodes": sorted(set(episodes)) if episodes else None,
    })


def retranslatable(entry: dict) -> bool:
    """An episode that has Greek now and could be translated again."""
    return entry.get("state") == "available" and entry.get("retranslatable") is not False


# --------------------------------------------------------------------------
# Requests
# --------------------------------------------------------------------------

def is_admin(user: User) -> bool:
    return getattr(user, "role", None) in {Role.ADMIN, "admin"}


def _episode_numbers(row: SubtitleRequest) -> set[int]:
    return {e.get("episode") for e in json.loads(row.episodes_json or "[]") if e.get("episode") is not None}


def _find_duplicate(
    session: Session,
    user: User,
    item: dict,
    season: int | None,
    episodes: list[int] | None,
    retranslate: bool,
) -> SubtitleRequest | None:
    """The user's still-running request that already covers this one, if any.

    A double tap, or asking the assistant again while the first is working,
    should point at the request in flight rather than file a second.
    """
    ext_id = item.get("tmdb_id") if item.get("media_type") == "movie" else item.get("tvdb_id")
    if not ext_id:
        return None
    id_clause = (
        SubtitleRequest.tmdb_id == ext_id
        if item.get("media_type") == "movie"
        else SubtitleRequest.tvdb_id == ext_id
    )
    rows = session.exec(
        select(SubtitleRequest)
        .where(
            SubtitleRequest.user_id == user.id,
            SubtitleRequest.media_type == item.get("media_type"),
            col(SubtitleRequest.status).in_(ACTIVE_REQUEST_STATUSES),
            SubtitleRequest.season == season,
            SubtitleRequest.retranslate == retranslate,
            id_clause,
        )
        .order_by(col(SubtitleRequest.created_at).desc())
    ).all()
    for row in rows:
        if item.get("media_type") == "movie" or (episodes and set(episodes) <= _episode_numbers(row)):
            return row
        if not episodes and season is not None:
            return row  # "the whole season" again while the whole season is running
    return None


def _normalise(value: str | None) -> str:
    if not value:
        return ""
    text = unicodedata.normalize("NFKD", value).lower()
    if not text.isascii():
        text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return _NON_WORD_RE.sub(" ", text).strip()


async def _plex_key(item: dict, *, propagate_unavailable: bool = False) -> str | None:
    """The local Plex rating key for a movie or show, best effort."""
    if not item.get("title"):
        return None
    reason = plex.unavailable_reason()
    if reason == "not_configured":
        return None
    if reason == "maintenance":
        if propagate_unavailable:
            raise ServiceMaintenanceError(plex.name)
        return None
    if reason == "circuit_breaker_open":
        if propagate_unavailable:
            raise CircuitBreakerOpenError(plex.name, plex.breaker.retry_after())
        return None
    try:
        hits = await plex.search(item["title"])
    except (ServiceMaintenanceError, CircuitBreakerOpenError) as exc:
        if propagate_unavailable:
            raise
        log.debug("Plex lookup for %s skipped: %s", item.get("title"), exc)
        return None
    except IntegrationError as exc:
        log.info("Plex lookup for %s failed: %s", item.get("title"), exc)
        return None
    same_type = [h for h in hits if h.get("media_type") == item.get("media_type")]
    wanted, year = _normalise(item.get("title")), item.get("year")

    def close_year(hit: dict) -> bool:
        # TMDB and Plex disagree by a year often enough (festival vs release).
        return not year or not hit.get("year") or abs(int(hit["year"]) - int(year)) <= 1

    for hit in same_type:
        if _normalise(hit.get("title")) == wanted and close_year(hit):
            return str(hit.get("rating_key") or "") or None
    return None


def _build_request_row(
    user: User,
    item: dict,
    season: int | None,
    response: dict,
    *,
    retranslate: bool,
    batch_id: str | None,
    plex_rating_key: str | None,
) -> SubtitleRequest:
    status = response.get("status") or IN_PROGRESS
    return SubtitleRequest(
        user_id=user.id or 0,
        omnisub_id=str(response.get("id") or ""),
        media_type=item["media_type"],
        title=response.get("title") or item.get("title") or "?",
        year=response.get("year") or item.get("year"),
        tmdb_id=item.get("tmdb_id"),
        tvdb_id=item.get("tvdb_id"),
        season=season,
        poster=item.get("poster"),
        language=response.get("language") or omnisub.language,
        status=status,
        episodes_json=json.dumps(response.get("episodes") or [], ensure_ascii=False),
        error=_extract_error(response),
        logs_json=_logs_json(response),
        throughput_json=_throughput_json(response),
        plex_rating_key=plex_rating_key,
        retranslate=retranslate,
        batch_id=batch_id,
        completed_at=None if status in ACTIVE_REQUEST_STATUSES else utcnow(),
    )


async def submit(
    session: Session | None,
    user: User,
    item: dict,
    season: int | None,
    episodes: list[int] | None,
    retranslate: bool = False,
    batch_id: str | None = None,
    plex_rating_key: str | None = None,
) -> tuple[SubtitleRequest, dict | None]:
    """File one request with Omnisub and record it. Returns (row, omnisub response).

    The response is None when an identical request was already in flight and
    that one is returned instead. A whole show goes through `submit_show`.
    """
    if not omnisub.configured:
        raise SubtitleError("not_configured")
    if item.get("media_type") not in ("movie", "show"):
        raise SubtitleError("bad_request")
    if item.get("media_type") == "show" and season is None:
        raise SubtitleError("season_required")

    with _session_scope(session) as db:
        if duplicate := _find_duplicate(db, user, item, season, episodes, retranslate):
            return duplicate, None

    response = await omnisub.request_subtitles({
        **omnisub_query(item),
        "season": season,
        "episodes": sorted(set(episodes)) if episodes else None,
        "retranslate": retranslate,
        "requested_by": user.username,
        "client_ref": str(user.id),
    })

    resolved_plex_key = plex_rating_key or await _plex_key(item)
    row = _build_request_row(
        user,
        item,
        season,
        response,
        retranslate=retranslate,
        batch_id=batch_id,
        plex_rating_key=resolved_plex_key,
    )
    with _session_scope(session) as db:
        db.add(row)
        db.commit()
        db.refresh(row)
    log.info(
        "Subtitle request %s (%s) filed for %s%s: %s",
        row.id, row.omnisub_id, user.username, " (retranslate)" if retranslate else "",
        response.get("summary"),
    )
    return row, response


async def max_episodes() -> int:
    try:
        caps = await omnisub.capabilities()
        return max(1, int(caps.get("max_episodes") or _DEFAULT_MAX_EPISODES))
    except (OmnisubError, TypeError, ValueError):
        return _DEFAULT_MAX_EPISODES


async def show_plan(item: dict, retranslate: bool) -> list[dict]:
    """Which seasons of a show a whole-show request covers, with episode counts.

    New subtitles: seasons where some downloaded episode lacks Greek.
    Retranslation: every season with downloaded episodes.
    """
    overview = await lookup(item, None)
    plan = []
    for s in overview.get("seasons") or []:
        downloaded = int(s.get("downloaded") or 0)
        missing = max(0, downloaded - int(s.get("with_subtitle") or 0))
        work = downloaded if retranslate else missing
        if work > 0:
            plan.append({"season": s["season"], "downloaded": downloaded, "missing": missing, "episodes": work})
    return plan


async def submit_show(
    session: Session | None,
    user: User,
    item: dict,
    retranslate: bool = False,
    seasons: list[int] | None = None,
) -> tuple[list[SubtitleRequest], list[dict | None]]:
    """A whole show (or selected seasons) as one request: one Omnisub request per
    season with work, chunked at Omnisub's episode cap, all under one batch id.

    Raises `nothing_to_do` when every downloaded episode already has Greek (and
    this is not a retranslation).
    """
    if not omnisub.configured:
        raise SubtitleError("not_configured")
    if item.get("media_type") != "show":
        raise SubtitleError("bad_request")

    plan, cap, plex_key = await asyncio.gather(
        show_plan(item, retranslate),
        max_episodes(),
        _plex_key(item),
    )
    if seasons:
        wanted_seasons = set(seasons)
        plan = [p for p in plan if p["season"] in wanted_seasons]
    if not plan:
        raise SubtitleError("nothing_to_do")

    read_sem = asyncio.Semaphore(_OMNISUB_READ_CONCURRENCY)

    async def _lookup_season(season_num: int) -> dict:
        async with read_sem:
            return await lookup(item, season_num)

    large_seasons = [entry["season"] for entry in plan if entry["downloaded"] > cap]
    season_details: dict[int, dict] = {}
    if large_seasons:
        details = await asyncio.gather(*(_lookup_season(s) for s in large_seasons))
        season_details = dict(zip(large_seasons, details, strict=True))

    work_items: list[tuple[int, list[int] | None]] = []
    for entry in plan:
        season_num = entry["season"]
        chunks: list[list[int] | None] = [None]
        if season_num in season_details:
            detail = season_details[season_num]
            wanted = [
                e["episode"] for e in detail.get("episodes") or []
                if e.get("episode") is not None and (
                    e.get("state") == "requestable" or (retranslate and retranslatable(e))
                )
            ]
            chunks = [wanted[i:i + cap] for i in range(0, len(wanted), cap)] or [None]
        for chunk in chunks:
            work_items.append((season_num, chunk))

    resolved: dict[int, tuple[SubtitleRequest, dict | None]] = {}
    to_submit: list[tuple[int, int, list[int] | None]] = []
    with _session_scope(session) as db:
        for idx, (season_num, chunk) in enumerate(work_items):
            if duplicate := _find_duplicate(db, user, item, season_num, chunk, retranslate):
                resolved[idx] = (duplicate, None)
            else:
                to_submit.append((idx, season_num, chunk))

    if to_submit:
        batch_id = uuid.uuid4().hex
        submit_sem = asyncio.Semaphore(_OMNISUB_SUBMIT_CONCURRENCY)
        base_query = omnisub_query(item)
        requested_by = user.username
        client_ref = str(user.id)

        async def _submit_chunk(season_num: int, chunk: list[int] | None) -> dict:
            async with submit_sem:
                return await omnisub.request_subtitles({
                    **base_query,
                    "season": season_num,
                    "episodes": sorted(set(chunk)) if chunk else None,
                    "retranslate": retranslate,
                    "requested_by": requested_by,
                    "client_ref": client_ref,
                })

        submit_results = await asyncio.gather(
            *(_submit_chunk(season_num, chunk) for _, season_num, chunk in to_submit),
            return_exceptions=True,
        )

        first_error: BaseException | None = None
        created_rows: list[tuple[SubtitleRequest, dict]] = []
        for (idx, season_num, _chunk), result in zip(to_submit, submit_results, strict=True):
            if isinstance(result, BaseException):
                if first_error is None:
                    first_error = result
                continue
            row = _build_request_row(
                user,
                item,
                season_num,
                result,
                retranslate=retranslate,
                batch_id=batch_id,
                plex_rating_key=plex_key,
            )
            created_rows.append((row, result))
            resolved[idx] = (row, result)

        if created_rows:
            with _session_scope(session) as db:
                for row, _response in created_rows:
                    db.add(row)
                db.commit()
                for row, response in created_rows:
                    db.refresh(row)
                    log.info(
                        "Subtitle request %s (%s) filed for %s%s: %s",
                        row.id, row.omnisub_id, user.username, " (retranslate)" if retranslate else "",
                        response.get("summary"),
                    )

        if first_error is not None:
            raise first_error

    rows = [resolved[i][0] for i in range(len(work_items))]
    responses = [resolved[i][1] for i in range(len(work_items))]
    return rows, responses


def _throughput_json(data: dict) -> str | None:
    value = data.get("throughput")
    return json.dumps(value) if isinstance(value, dict) else None


def _extract_error(data: dict) -> str | None:
    err = data.get("error") or data.get("last_error")
    if isinstance(err, str) and err.strip():
        return err.strip()[:1000]
    for ep in data.get("episodes") or []:
        if ep.get("state") in (*ERROR_STATES, "unavailable", "paused"):
            ep_err = ep.get("error") or ep.get("last_error") or ep.get("detail")
            if isinstance(ep_err, str) and ep_err.strip():
                return ep_err.strip()[:1000]
    return None


def _logs_json(data: dict) -> str | None:
    logs = data.get("logs")
    if not isinstance(logs, list) or not logs:
        return None
    cleaned = [str(line)[:500] for line in logs[-50:] if line is not None]
    return json.dumps(cleaned, ensure_ascii=False) if cleaned else None


def _logs(row: SubtitleRequest) -> list[str]:
    try:
        value = json.loads(row.logs_json or "[]")
    except ValueError:
        return []
    return [str(x) for x in value] if isinstance(value, list) else []


def _throughput(row: SubtitleRequest) -> dict:
    try:
        value = json.loads(row.throughput_json or "null")
    except ValueError:
        value = None
    return value if isinstance(value, dict) else {"reason": None, "paused_until": None}


@dataclass
class RefreshResult:
    """Structured outcome of refreshing subtitle requests from Omnisub."""

    rows: list[SubtitleRequest]
    degraded: dict[str, str] = field(default_factory=dict)
    maintenance: list[str] = field(default_factory=list)
    retry_after: int | None = None


def omnisub_health_snapshot() -> tuple[dict[str, str], list[str], int | None]:
    """Return current Omnisub maintenance / open-breaker health without making I/O calls."""
    if not omnisub.configured:
        return {}, [], None
    if is_service_in_maintenance("omnisub"):
        return {}, ["omnisub"], None
    if omnisub.breaker.is_open:
        retry_s = max(0, int(omnisub.breaker.retry_after()))
        breaker_err = OmnisubCircuitBreakerOpenError(retry_s)
        return {"omnisub": sanitize_error_message(breaker_err.public_message)}, [], retry_s
    return {}, [], None


async def refresh_many_with_status(
    session: Session | None, rows: list[SubtitleRequest]
) -> RefreshResult:
    """Pull the latest state from Omnisub for a batch of rows concurrently via
    ``run_bounded_batch``, applying all row updates in one transaction and
    returning per-call health metadata (``degraded``, ``maintenance``, ``retry_after``).
    """
    global _last_refresh_degraded
    if refresh_many is not _default_refresh_many:
        patched_rows = await refresh_many(session, rows)
        return RefreshResult(rows=patched_rows, degraded={}, maintenance=[], retry_after=None)
    if not rows:
        return RefreshResult(rows=[])
    if is_service_in_maintenance("omnisub"):
        _last_refresh_degraded = False
        _subtitle_outages.clear(_SUBTITLE_REFRESH_OUTAGE_KEY)
        return RefreshResult(rows=rows, degraded={}, maintenance=["omnisub"], retry_after=None)
    if omnisub.breaker.is_open:
        _last_refresh_degraded = True
        retry_s = max(0, int(omnisub.breaker.retry_after()))
        log.debug(
            "Skipping subtitle refresh for %d request(s) (Omnisub circuit breaker open, retry in %ds)",
            len(rows),
            retry_s,
        )
        breaker_err = OmnisubCircuitBreakerOpenError(retry_s)
        return RefreshResult(
            rows=rows,
            degraded={"omnisub": sanitize_error_message(breaker_err.public_message)},
            maintenance=[],
            retry_after=retry_s,
        )

    async def _fetch(row: SubtitleRequest) -> dict:
        return await omnisub.get_request(row.omnisub_id)

    batch = await run_bounded_batch(
        rows,
        _fetch,
        concurrency=_OMNISUB_READ_CONCURRENCY,
    )

    dirty = False
    plex_pending: list[tuple[SubtitleRequest, list[dict]]] = []
    notify_pending: list[SubtitleRequest] = []
    progress_pending: list[SubtitleRequest] = []
    updated_rows: list[SubtitleRequest] = []
    succeeded_count = 0
    maintenance_count = 0
    breaker_open_error: BaseException | None = None
    outage_errors: list[OmnisubError] = []

    row_ids = [row.id for row in rows if row.id is not None]
    with _session_scope(session) as db:
        db_rows_by_id: dict[int, SubtitleRequest] = {}
        if row_ids:
            loaded = db.exec(
                select(SubtitleRequest).where(col(SubtitleRequest.id).in_(row_ids))
            ).all()
            db_rows_by_id = {r.id: r for r in loaded if r.id is not None}

        for entry in batch.items:
            orig_row = entry.item
            target = db_rows_by_id.get(orig_row.id) if orig_row.id is not None else orig_row
            if target is None:
                continue

            if entry.skipped:
                if isinstance(batch.aborted_by, ServiceMaintenanceError):
                    maintenance_count += 1
                elif isinstance(batch.aborted_by, CircuitBreakerOpenError):
                    if breaker_open_error is None:
                        breaker_open_error = batch.aborted_by
                updated_rows.append(target)
                continue

            if entry.error is not None:
                err = entry.error
                if isinstance(err, ServiceMaintenanceError):
                    maintenance_count += 1
                    updated_rows.append(target)
                    continue
                if isinstance(err, CircuitBreakerOpenError):
                    if breaker_open_error is None:
                        breaker_open_error = err
                    updated_rows.append(target)
                    continue
                if isinstance(err, OmnisubError):
                    if err.status_code == 404:
                        # Omnisub no longer knows it (its database was reset). Nothing will
                        # ever finish, so stop presenting it as in progress.
                        was = target.status
                        target.status = "failed"
                        target.error = target.error or "Request not found in translator"
                        target.completed_at = target.completed_at or utcnow()
                        target.updated_at = utcnow()
                        db.add(target)
                        dirty = True
                        succeeded_count += 1
                        if was in ACTIVE_REQUEST_STATUSES:
                            notify_pending.append(target)
                    elif _is_breaker_open_error(err):
                        if breaker_open_error is None:
                            breaker_open_error = err
                    else:
                        outage_errors.append(err)
                    updated_rows.append(target)
                    continue
                raise err

            data = entry.value or {}
            succeeded_count += 1
            previous = {
                e.get("episode_name"): e.get("state") for e in json.loads(target.episodes_json or "[]")
            }
            episodes = data.get("episodes") or []
            newly_done = [
                e for e in episodes
                if e.get("state") in ("completed", "complete")
                and previous.get(e.get("episode_name")) not in ("completed", "complete")
            ]

            was = target.status
            target.status = data.get("status") or target.status
            target.episodes_json = json.dumps(episodes, ensure_ascii=False)
            target.error = _extract_error(data) or target.error
            target.logs_json = _logs_json(data) or target.logs_json
            target.throughput_json = _throughput_json(data) or target.throughput_json
            target.updated_at = utcnow()
            if target.status not in ACTIVE_REQUEST_STATUSES and target.completed_at is None:
                target.completed_at = utcnow()
            db.add(target)
            dirty = True
            updated_rows.append(target)

            if newly_done:
                plex_pending.append((target, newly_done))
            if was in ACTIVE_REQUEST_STATUSES and target.status not in ACTIVE_REQUEST_STATUSES:
                notify_pending.append(target)
            elif target.status in ACTIVE_REQUEST_STATUSES:
                progress_pending.append(target)

        if dirty:
            db.commit()

    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    retry_after: int | None = None

    if maintenance_count > 0 or isinstance(batch.aborted_by, ServiceMaintenanceError):
        maintenance.append("omnisub")
    if breaker_open_error is not None:
        if isinstance(breaker_open_error, CircuitBreakerOpenError):
            retry_after = max(0, int(breaker_open_error.retry_after))
            degraded["omnisub"] = sanitize_error_message(breaker_open_error.public_message)
        else:
            degraded["omnisub"] = sanitize_error_message(breaker_open_error)
    elif outage_errors:
        degraded["omnisub"] = sanitize_error_message(
            outage_errors[0].public_message or outage_errors[0]
        )

    if outage_errors and succeeded_count == 0:
        _last_refresh_degraded = True
        _subtitle_outages.record_failure(
            _SUBTITLE_REFRESH_OUTAGE_KEY,
            log,
            "Could not refresh %d subtitle request(s) from Omnisub: %s",
            len(outage_errors),
            outage_errors[0],
            repeat_message="Still unable to refresh %d subtitle request(s) from Omnisub: %s",
        )
    elif breaker_open_error is not None and succeeded_count == 0:
        _last_refresh_degraded = True
        log.debug(
            "Skipping subtitle refresh for %d request(s) (Omnisub circuit breaker open): %s",
            len(rows),
            breaker_open_error,
        )
    elif outage_errors:
        _last_refresh_degraded = False
        log.debug(
            "Could not refresh %d/%d subtitle request(s) from Omnisub: %s",
            len(outage_errors),
            len(rows),
            outage_errors[0],
        )
    elif succeeded_count > 0:
        _last_refresh_degraded = False
        _subtitle_outages.record_recovery(
            _SUBTITLE_REFRESH_OUTAGE_KEY,
            log,
            "Omnisub subtitle refresh recovered",
        )
    elif maintenance_count > 0:
        _last_refresh_degraded = False
        _subtitle_outages.clear(_SUBTITLE_REFRESH_OUTAGE_KEY)

    if plex_pending:
        await _refresh_plex_many(session, plex_pending)
    if notify_pending or progress_pending:
        await _notify_many(session, notify_pending, progress_pending)
    return RefreshResult(
        rows=updated_rows,
        degraded=degraded,
        maintenance=maintenance,
        retry_after=retry_after,
    )


async def refresh_many(session: Session | None, rows: list[SubtitleRequest]) -> list[SubtitleRequest]:
    """Pull the latest state from Omnisub for a batch of rows concurrently,
    applying all row updates in one transaction before refreshing Plex and notifying.
    """
    return (await refresh_many_with_status(session, rows)).rows


_default_refresh_many = refresh_many


def batch_rows(session: Session, row: SubtitleRequest) -> list[SubtitleRequest]:
    if not row.batch_id:
        return [row]
    return list(session.exec(
        select(SubtitleRequest)
        .where(SubtitleRequest.batch_id == row.batch_id)
        .order_by(col(SubtitleRequest.id))
    ).all())


def rollup(statuses: list[str]) -> str:
    """One status for a batch, from its rows' Omnisub rollups."""
    active = [s for s in statuses if s in ACTIVE_REQUEST_STATUSES]
    if active:
        unique = set(active)
        if len(unique) == 1:
            return active[0]
        return IN_PROGRESS
    if statuses and all(s in ("completed", "complete") for s in statuses):
        return "completed"
    if any(s in ("completed", "complete", "partial") for s in statuses):
        return "partial"
    if any(s in ERROR_STATES for s in statuses):
        return "failed"
    if any(s == "cancelled" for s in statuses):
        return "cancelled"
    return "unavailable"


def _counts(rows: list[SubtitleRequest]) -> tuple[int, int]:
    episodes = [e for r in rows for e in json.loads(r.episodes_json or "[]")]
    done = sum(1 for e in episodes if e.get("state") in DONE_STATES)
    return done, len(episodes)


@dataclass(frozen=True)
class _PreparedSubtitleNotification:
    user_id: int
    kind: str
    title: str
    request_id: int | None
    done: int
    total: int
    lead_snapshot: SubtitleRequest


def _batch_dedupe_key(row: SubtitleRequest) -> tuple[str, Any]:
    if row.batch_id:
        return ("batch", row.batch_id)
    if row.id is not None:
        return ("row", row.id)
    return ("obj", id(row))


def _dedupe_by_batch(rows: list[SubtitleRequest]) -> list[SubtitleRequest]:
    seen: set[tuple[str, Any]] = set()
    unique: list[SubtitleRequest] = []
    for row in rows:
        key = _batch_dedupe_key(row)
        if key not in seen:
            seen.add(key)
            unique.append(row)
    return unique


def _lead_snapshot(lead: SubtitleRequest) -> SubtitleRequest:
    """Detached copy of the fields push_scope reads, safe after session close/commit."""
    return SubtitleRequest(
        user_id=lead.user_id,
        omnisub_id=lead.omnisub_id,
        media_type=lead.media_type,
        title=lead.title,
        season=lead.season,
        batch_id=lead.batch_id,
        episodes_json=lead.episodes_json,
    )


async def _notify_many(
    session: Session | None,
    notify_pending: list[SubtitleRequest],
    progress_pending: list[SubtitleRequest],
) -> None:
    """Evaluate completion and quota-progress notifications in one SQLite
    transaction, commit all timestamp updates together, and dispatch Web Push
    notifications concurrently with bounded concurrency."""
    quota_progress = [
        row for row in progress_pending if _throughput(row).get("reason") == "quota"
    ]
    notify_candidates = _dedupe_by_batch(notify_pending)
    progress_candidates = _dedupe_by_batch(quota_progress)
    if not notify_candidates and not progress_candidates:
        return

    prepared: list[_PreparedSubtitleNotification] = []
    user_locales: dict[int, str | None] = {}
    subscriptions_by_user: dict[int, list[PushSubscription]] = {}

    all_candidates = [*notify_candidates, *progress_candidates]
    batch_ids = list({r.batch_id for r in all_candidates if r.batch_id})
    standalone_ids = list({r.id for r in all_candidates if not r.batch_id and r.id is not None})

    with _session_scope(session) as db:
        by_batch: dict[str, list[SubtitleRequest]] = {}
        by_id: dict[int, SubtitleRequest] = {}

        if batch_ids or standalone_ids:
            conditions = []
            if batch_ids:
                conditions.append(col(SubtitleRequest.batch_id).in_(batch_ids))
            if standalone_ids:
                conditions.append(col(SubtitleRequest.id).in_(standalone_ids))
            where_clause = or_(*conditions) if len(conditions) > 1 else conditions[0]
            loaded = list(
                db.exec(
                    select(SubtitleRequest)
                    .where(where_clause)
                    .order_by(col(SubtitleRequest.id))
                ).all()
            )
            for r in loaded:
                if r.id is not None:
                    by_id[r.id] = r
                if r.batch_id:
                    by_batch.setdefault(r.batch_id, []).append(r)

        def _resolve_rows(candidate: SubtitleRequest) -> list[SubtitleRequest]:
            if candidate.id is not None:
                if candidate.id not in by_id:
                    return []
                current = by_id[candidate.id]
                if current.batch_id:
                    return by_batch.get(current.batch_id, [current])
                return [current]
            if candidate.batch_id:
                return by_batch.get(candidate.batch_id, [candidate])
            return [candidate]

        now = utcnow()
        dirty = False

        for candidate in notify_candidates:
            rows = _resolve_rows(candidate)
            if not rows:
                continue
            status = rollup([r.status for r in rows])
            if status in ACTIVE_REQUEST_STATUSES or status == "cancelled":
                continue  # still going, or user-cancelled
            if any(r.notified_at is not None for r in rows):
                continue  # already notified for this request/batch

            for r in rows:
                r.notified_at = now
                db.add(r)
            dirty = True

            done, total = _counts(rows)
            if status == "completed":
                kind = "redo" if rows[0].retranslate else "completed"
            elif status == "partial":
                kind = "partial"
            else:
                kind = "failed"
            lead = rows[0]
            prepared.append(
                _PreparedSubtitleNotification(
                    user_id=lead.user_id,
                    kind=kind,
                    title=lead.title,
                    request_id=lead.id,
                    done=done,
                    total=total,
                    lead_snapshot=_lead_snapshot(lead),
                )
            )

        for candidate in progress_candidates:
            rows = _resolve_rows(candidate)
            if not rows:
                continue
            lead = rows[0]
            done, total = _counts(rows)
            if not done or done >= total:
                continue
            last = lead.last_progress_push_at
            if last and now - ensure_utc(last) < _PROGRESS_PUSH_EVERY:
                continue
            lead.last_progress_push_at = now
            db.add(lead)
            dirty = True
            prepared.append(
                _PreparedSubtitleNotification(
                    user_id=lead.user_id,
                    kind="progress",
                    title=lead.title,
                    request_id=lead.id,
                    done=done,
                    total=total,
                    lead_snapshot=_lead_snapshot(lead),
                )
            )

        if dirty:
            db.commit()

        if prepared:
            user_ids = list({item.user_id for item in prepared})
            user_locales = {
                u.id: u.locale
                for u in db.exec(select(User).where(col(User.id).in_(user_ids))).all()
                if u.id is not None
            }
            for sub in db.exec(
                select(PushSubscription).where(col(PushSubscription.user_id).in_(user_ids))
            ).all():
                subscriptions_by_user.setdefault(sub.user_id, []).append(sub)

    if not prepared:
        return

    # Imported here to keep this module importable without the push
    # machinery (and its key file) in tests that never notify.
    from app import push

    use_prefetched_locale = push.locale_of is push._default_locale_of
    use_prefetched_push = push.notify_subtitles is push._default_notify_subtitles
    notify_sem = asyncio.Semaphore(_NOTIFY_PUSH_CONCURRENCY)

    async def _send_one(item: _PreparedSubtitleNotification) -> None:
        async with notify_sem:
            try:
                locale = (
                    (user_locales.get(item.user_id) or settings.default_locale)
                    if use_prefetched_locale
                    else push.locale_of(item.user_id)
                )
                scope = push_scope([item.lead_snapshot], locale)
                if use_prefetched_push:
                    await push.notify_subtitles(
                        item.user_id,
                        item.kind,
                        item.title,
                        scope,
                        item.request_id,
                        done=item.done,
                        total=item.total,
                        locale=locale,
                        subscriptions=subscriptions_by_user.get(item.user_id, []),
                    )
                else:
                    await push.notify_subtitles(
                        item.user_id,
                        item.kind,
                        item.title,
                        scope,
                        item.request_id,
                        done=item.done,
                        total=item.total,
                    )
            except Exception as exc:  # noqa: BLE001 - isolate per notification
                log.warning(
                    "Subtitle notification failed for request %s (user %s, kind=%s): %s",
                    item.request_id,
                    item.user_id,
                    item.kind,
                    exc,
                )

    await asyncio.gather(*(_send_one(item) for item in prepared))


async def _notify(session: Session | None, row: SubtitleRequest) -> None:
    """Tell the requester, once the request — or its whole batch — has finished."""
    await _notify_many(session, [row], [])


async def _maybe_progress_push(session: Session | None, row: SubtitleRequest) -> None:
    """While the daily quota holds the rest back, say once a day how far it got."""
    await _notify_many(session, [], [row])


async def _refresh_plex_many(
    session: Session | None,
    pending: list[tuple[SubtitleRequest, list[dict]]],
) -> None:
    if not pending:
        return
    reason = plex.unavailable_reason()
    if reason is not None:
        if reason == "maintenance":
            log.debug("Plex refresh skipped (maintenance mode)")
        elif reason == "circuit_breaker_open":
            log.debug(
                "Plex refresh skipped (circuit breaker open, retry in %ds)",
                plex.breaker.retry_after(),
            )
        return

    missing_key_rows: list[tuple[SubtitleRequest, dict]] = [
        (row, {"title": row.title, "year": row.year, "media_type": row.media_type})
        for row, _ in pending
        if not row.plex_rating_key
    ]
    if missing_key_rows:
        async def _lookup_key(entry: tuple[SubtitleRequest, dict]) -> str | None:
            return await _plex_key(entry[1], propagate_unavailable=True)

        key_outcome = await run_bounded_batch(
            missing_key_rows,
            _lookup_key,
            concurrency=_PLEX_REFRESH_CONCURRENCY,
        )
        updates: list[tuple[SubtitleRequest, str]] = [
            (entry.item[0], entry.value)
            for entry in key_outcome.succeeded
            if entry.value
        ]
        if updates:
            update_ids = [r.id for r, _ in updates if r.id is not None]
            with _session_scope(session) as db:
                db_rows_by_id: dict[int, SubtitleRequest] = {}
                if update_ids:
                    loaded = db.exec(
                        select(SubtitleRequest).where(col(SubtitleRequest.id).in_(update_ids))
                    ).all()
                    db_rows_by_id = {r.id: r for r in loaded if r.id is not None}
                updated_keys = False
                for orig_row, found_key in updates:
                    orig_row.plex_rating_key = found_key
                    target = db_rows_by_id.get(orig_row.id) if orig_row.id is not None else orig_row
                    if target is not None:
                        target.plex_rating_key = found_key
                        db.add(target)
                        updated_keys = True
                if updated_keys:
                    db.commit()
        if key_outcome.aborted:
            log.debug("Plex refresh skipped during key lookup: %s", key_outcome.aborted_by)
            return

    # Extract pure values before concurrent Plex I/O so Session is never touched concurrently.
    targets: list[tuple[int | None, str, str, list[dict]]] = [
        (row.id, row.plex_rating_key, row.media_type, episodes)
        for row, episodes in pending
        if row.plex_rating_key
    ]
    if not targets:
        return

    resolve_abort = asyncio.Event()

    async def _resolve_row_keys(
        target: tuple[int | None, str, str, list[dict]],
    ) -> list[str]:
        _row_id, rating_key, media_type, episodes = target
        if media_type != "show":
            return [rating_key]
        by_season: dict[int, list[int]] = {}
        for e in episodes:
            if e.get("season") is not None and e.get("episode") is not None:
                by_season.setdefault(e["season"], []).append(e["episode"])
        if not by_season:
            return [rating_key]
        season_outcome = await run_bounded_batch(
            by_season.items(),
            lambda pair: plex.episode_keys(rating_key, pair[0], pair[1]),
            concurrency=_PLEX_REFRESH_CONCURRENCY,
            abort_event=resolve_abort,
        )
        if season_outcome.aborted and season_outcome.aborted_by is not None:
            raise season_outcome.aborted_by
        if season_outcome.has_errors and season_outcome.errors[0].error is not None:
            raise season_outcome.errors[0].error
        episode_keys = [k for batch in season_outcome.values for k in batch]
        return episode_keys or [rating_key]

    resolve_outcome = await run_bounded_batch(
        targets,
        _resolve_row_keys,
        concurrency=_PLEX_REFRESH_CONCURRENCY,
        abort_event=resolve_abort,
    )
    for entry in resolve_outcome.errors:
        if isinstance(entry.error, IntegrationError):
            # The subtitle is on disk regardless; Plex's next scheduled scan finds it.
            log.warning(
                "Plex refresh after subtitle request %s failed: %s",
                entry.item[0],
                entry.error,
            )
        elif entry.error is not None:
            raise entry.error
    if resolve_outcome.aborted:
        log.debug("Plex refresh skipped while resolving episode keys: %s", resolve_outcome.aborted_by)
        return

    unique_keys = list(dict.fromkeys(k for batch in resolve_outcome.values for k in batch))
    if not unique_keys:
        return

    refresh_outcome = await run_bounded_batch(
        unique_keys,
        plex.refresh_item,
        concurrency=_PLEX_REFRESH_CONCURRENCY,
    )
    row_ids = [row_id for row_id, _, _, _ in targets]
    for entry in refresh_outcome.errors:
        if isinstance(entry.error, IntegrationError):
            log.warning(
                "Plex refresh for item %s (subtitle requests %s) failed: %s",
                entry.item,
                row_ids,
                entry.error,
            )
        elif entry.error is not None:
            raise entry.error
    refreshed_count = len(refresh_outcome.succeeded)
    if refreshed_count:
        log.info("Refreshed %d Plex item(s) for subtitle request(s) %s", refreshed_count, row_ids)
    if refresh_outcome.aborted:
        log.debug(
            "Plex refresh aborted for subtitle request(s) %s: %s",
            row_ids,
            refresh_outcome.aborted_by,
        )


async def _refresh_plex(session: Session | None, row: SubtitleRequest, episodes: list[dict]) -> None:
    await _refresh_plex_many(session, [(row, episodes)])


@dataclass(frozen=True)
class _CancelTarget:
    row_id: int | None
    season: int | None
    omnisub_id: str


@dataclass
class CancelResult:
    """Structured outcome of cancelling a subtitle request or multi-season batch."""

    rows: list[SubtitleRequest]
    cancelled_count: int = 0
    failed_count: int = 0
    cancelled_seasons: list[int] = field(default_factory=list)
    failed_seasons: list[int] = field(default_factory=list)
    degraded: dict[str, str] = field(default_factory=dict)
    maintenance: list[str] = field(default_factory=list)
    retry_after: int | None = None

    @property
    def partial(self) -> bool:
        return self.failed_count > 0


def partial_cancel_message(result: CancelResult, locale: str) -> str:
    """User-facing message when a multi-season cancel succeeds for some seasons and fails for others."""
    el = locale == "el"
    cancelled = result.cancelled_count
    failed = result.failed_count
    if result.failed_seasons:
        seasons_str = ", ".join(f"S{s}" for s in result.failed_seasons)
        if el:
            return (
                f"Ακυρώθηκαν {cancelled} σεζόν, αλλά δεν ήταν δυνατή η ακύρωση για {seasons_str}. "
                "Δοκίμασε ξανά για όσες έμειναν ενεργές."
            )
        return (
            f"Cancelled {cancelled} season{'s' if cancelled != 1 else ''}, "
            f"but could not cancel {seasons_str}. Retry to cancel the remaining active seasons."
        )
    if el:
        return (
            f"Ακυρώθηκαν {cancelled} από τα {cancelled + failed} αιτήματα. "
            "Δοκίμασε ξανά για όσα έμειναν ενεργά."
        )
    return (
        f"Cancelled {cancelled} of {cancelled + failed} requests. "
        "Retry to cancel the remaining active requests."
    )


@overload
async def cancel_request(
    session: Session | None,
    row: SubtitleRequest,
    *,
    with_outcome: Literal[False] = False,
) -> list[SubtitleRequest]: ...


@overload
async def cancel_request(
    session: Session | None,
    row: SubtitleRequest,
    *,
    with_outcome: Literal[True],
) -> CancelResult: ...


async def cancel_request(
    session: Session | None,
    row: SubtitleRequest,
    *,
    with_outcome: bool = False,
) -> list[SubtitleRequest] | CancelResult:
    """Cancel an active subtitle request (or its whole batch) on Omnisub and locally.

    Runs remote cancellations through ``run_bounded_batch`` (treating 404 as cancelled)
    and commits local ``cancelled`` updates for every season that succeeded remotely
    before reporting any failed or skipped seasons. Raises only when zero remote
    seasons cancel.
    """
    with _session_scope(session) as db:
        current = db.get(SubtitleRequest, row.id) if row.id is not None else row
        if current is None:
            return CancelResult(rows=[]) if with_outcome else []
        rows = batch_rows(db, current)
        active = [r for r in rows if r.status in ACTIVE_REQUEST_STATUSES]
        if not active:
            if rollup([r.status for r in rows]) == "cancelled":
                return CancelResult(rows=rows) if with_outcome else rows
            raise SubtitleError("already_finished")
        remote_targets = [
            _CancelTarget(row_id=r.id, season=r.season, omnisub_id=r.omnisub_id)
            for r in active
            if r.omnisub_id
        ]
        local_only_rows = [r for r in active if not r.omnisub_id]
        anchor_id = current.id

    succeeded_targets: list[_CancelTarget] = []
    failed_targets: list[_CancelTarget] = []
    degraded: dict[str, str] = {}
    maintenance: list[str] = []
    retry_after: int | None = None

    if remote_targets:
        if is_service_in_maintenance("omnisub"):
            raise OmnisubMaintenanceError("service is in maintenance mode")
        if omnisub.breaker.is_open:
            raise OmnisubCircuitBreakerOpenError(omnisub.breaker.retry_after())

        async def _cancel_remote(target: _CancelTarget) -> _CancelTarget:
            try:
                await omnisub.cancel_request(target.omnisub_id)
            except OmnisubError as exc:
                if exc.status_code != 404:
                    raise
            return target

        batch = await run_bounded_batch(
            remote_targets,
            _cancel_remote,
            concurrency=_OMNISUB_READ_CONCURRENCY,
        )

        for entry in batch.errors:
            if entry.error is not None and not isinstance(entry.error, IntegrationError):
                raise entry.error

        succeeded_targets = [entry.item for entry in batch.succeeded]
        if not succeeded_targets:
            if batch.aborted_by is not None:
                raise batch.aborted_by
            if batch.errors and batch.errors[0].error is not None:
                raise batch.errors[0].error

        for entry in batch.items:
            if entry.ok:
                continue
            failed_targets.append(entry.item)

        if isinstance(batch.aborted_by, ServiceMaintenanceError):
            maintenance.append("omnisub")
        elif isinstance(batch.aborted_by, CircuitBreakerOpenError):
            retry_after = max(0, int(batch.aborted_by.retry_after))
            degraded["omnisub"] = sanitize_error_message(batch.aborted_by.public_message)
        elif batch.errors:
            first_err = batch.errors[0].error
            if isinstance(first_err, IntegrationError):
                degraded["omnisub"] = sanitize_error_message(
                    first_err.public_message or first_err
                )
            elif first_err is not None:
                degraded["omnisub"] = sanitize_error_message(first_err)

    succeeded_ids = [t.row_id for t in succeeded_targets if t.row_id is not None]
    local_only_ids = [r.id for r in local_only_rows if r.id is not None]
    cancel_ids = succeeded_ids + local_only_ids
    succeeded_omnisub_ids = {t.omnisub_id for t in succeeded_targets}

    now = utcnow()
    with _session_scope(session) as db:
        if cancel_ids:
            to_cancel = list(
                db.exec(
                    select(SubtitleRequest).where(col(SubtitleRequest.id).in_(cancel_ids))
                ).all()
            )
        else:
            to_cancel = [
                r
                for r in active
                if not r.omnisub_id or r.omnisub_id in succeeded_omnisub_ids
            ]
        for r in to_cancel:
            episodes = json.loads(r.episodes_json or "[]")
            for ep in episodes:
                if ep.get("state") in ACTIVE_STATES or ep.get("state") == IN_PROGRESS:
                    ep["state"] = "cancelled"
            r.episodes_json = json.dumps(episodes, ensure_ascii=False)
            r.status = "cancelled"
            r.completed_at = r.completed_at or now
            r.updated_at = now
            r.seen_at = r.seen_at or now
            db.add(r)
        if to_cancel:
            db.commit()
        if anchor_id is not None:
            anchor = db.get(SubtitleRequest, anchor_id)
            if anchor is not None:
                final_rows = batch_rows(db, anchor)
            else:
                final_rows = rows
        else:
            final_rows = rows

    if not with_outcome:
        return final_rows

    cancelled_seasons = sorted(
        {
            *(t.season for t in succeeded_targets if t.season is not None),
            *(r.season for r in local_only_rows if r.season is not None),
        }
    )
    failed_seasons = sorted({t.season for t in failed_targets if t.season is not None})
    return CancelResult(
        rows=final_rows,
        cancelled_count=len(to_cancel),
        failed_count=len(failed_targets),
        cancelled_seasons=cancelled_seasons,
        failed_seasons=failed_seasons,
        degraded=degraded,
        maintenance=maintenance,
        retry_after=retry_after,
    )


async def poll_once() -> int:
    """Refresh every request still in progress. Returns how many were checked."""
    global _last_refresh_degraded
    if not omnisub.configured or is_service_in_maintenance("omnisub"):
        _last_refresh_degraded = False
        _subtitle_outages.clear(_SUBTITLE_REFRESH_OUTAGE_KEY)
        return 0
    if omnisub.breaker.is_open:
        _last_refresh_degraded = True
        log.debug(
            "Subtitle poll skipped (Omnisub circuit breaker open, retry in %ds)",
            omnisub.breaker.retry_after(),
        )
        return 0
    rows = await run_db(
        lambda session: list(
            session.exec(
                select(SubtitleRequest).where(
                    col(SubtitleRequest.status).in_(ACTIVE_REQUEST_STATUSES)
                )
            ).all()
        )
    )
    if not rows:
        _last_refresh_degraded = False
        return 0
    await refresh_many(None, rows)
    return len(rows)


async def poll_loop() -> None:
    """Background watcher: keeps statuses current and refreshes Plex as episodes land."""
    await run_adaptive_poll_loop(
        tick=lambda: poll_once(),
        get_base_interval=lambda: max(15, settings.subtitle_poll_interval),
        max_backoff_seconds=SUBTITLE_POLL_MAX_BACKOFF_SECONDS,
        outages=_subtitle_outages,
        outage_key=_SUBTITLE_POLL_OUTAGE_KEY,
        logger=log,
        is_degraded=lambda: _last_refresh_degraded,
        failure_message="Subtitle request poll failed: %s",
        repeat_failure_message="Subtitle request poll still failing: %s",
        recovery_message="Subtitle request poll recovered",
    )


# --------------------------------------------------------------------------
# Timing fix
# --------------------------------------------------------------------------

async def shift_timing(item: dict, season: int | None, episode: int | None, offset_ms: int) -> dict:
    """Ask Omnisub to move one episode's (or a movie's) Greek subtitles, then refresh Plex."""
    query = {**omnisub_query(item), "offset_ms": int(offset_ms)}
    if item.get("media_type") == "show":
        query.update({"season": season, "episodes": [episode]})
    result = await omnisub.shift(query)

    reason = plex.unavailable_reason()
    if reason is not None:
        if reason == "maintenance":
            log.debug("Plex refresh after timing fix skipped (maintenance mode)")
        elif reason == "circuit_breaker_open":
            log.debug(
                "Plex refresh after timing fix skipped (circuit breaker open, retry in %ds)",
                plex.breaker.retry_after(),
            )
        return result

    try:
        key = await _plex_key(item, propagate_unavailable=True)
        if key and item.get("media_type") == "show":
            keys = await plex.episode_keys(key, season, [episode])
        else:
            keys = [key] if key else []
        if keys:
            outcome = await run_bounded_batch(
                keys,
                plex.refresh_item,
                concurrency=_PLEX_REFRESH_CONCURRENCY,
            )
            for entry in outcome.errors:
                if isinstance(entry.error, IntegrationError):
                    log.warning("Plex refresh after timing fix failed: %s", entry.error)
                elif entry.error is not None:
                    raise entry.error
            if outcome.aborted:
                log.debug("Plex refresh after timing fix skipped: %s", outcome.aborted_by)
    except (ServiceMaintenanceError, CircuitBreakerOpenError) as exc:
        log.debug("Plex refresh after timing fix skipped: %s", exc)
    except IntegrationError as exc:
        log.warning("Plex refresh after timing fix failed: %s", exc)
    return result


# --------------------------------------------------------------------------
# Seen / unseen (the in-app badge for people without push)
# --------------------------------------------------------------------------

def _finished_unseen(session: Session, user: User) -> list[SubtitleRequest]:
    return list(session.exec(
        select(SubtitleRequest).where(
            SubtitleRequest.user_id == user.id,
            ~col(SubtitleRequest.status).in_(ACTIVE_REQUEST_STATUSES),
            SubtitleRequest.status != "cancelled",
            SubtitleRequest.seen_at == None,  # SQL IS NULL
        )
    ).all())


def unseen_count(session: Session, user: User) -> int:
    """Finished requests (a batch counts once) the user has not looked at yet."""
    keys = {r.batch_id or f"row-{r.id}" for r in _finished_unseen(session, user)}
    return len(keys)


def mark_seen(session: Session, user: User) -> None:
    now = utcnow()
    for row in _finished_unseen(session, user):
        row.seen_at = now
        session.add(row)
    session.commit()


# --------------------------------------------------------------------------
# Presentation
# --------------------------------------------------------------------------

# Omnisub detail codes that are safe and meaningful to show anyone. Anything
# else (raw errors, which can carry server paths) is for the owner only.
_SAFE_DETAIL = re.compile(r"^(?:[a-z_]+|[^\\/:]+\.(?:srt|ass|ssa))$")


def safe_detail(detail: Any, admin: bool) -> str | None:
    if not detail:
        return None
    text = str(detail)
    return text if admin or _SAFE_DETAIL.match(text) else None


_PATH_RE = re.compile(r"(?:[A-Za-z]:\\|\\\\|/)[^\s\"']+")


def _sanitize_error(text: str) -> str:
    return _PATH_RE.sub("[server-path]", text).strip()


def _plain_error(
    rows: list[SubtitleRequest],
    episodes: list[dict],
    throughput: dict | None,
    admin: bool,
) -> str | None:
    if note := throughput_note(throughput):
        return note
    raw_errors = [r.error for r in rows if r.error]
    if raw_errors:
        err = raw_errors[0]
        if err in _ERRORS:
            return error_message(err, "en")
        return err if admin else _sanitize_error(err)
    for ep in episodes:
        state = ep.get("state")
        if state in (*ERROR_STATES, "unavailable", "paused"):
            if ep_err := (ep.get("error") or ep.get("last_error")):
                return str(ep_err) if admin else _sanitize_error(str(ep_err))
            if why := reason(state, ep.get("source"), ep.get("detail"), ep.get("origin")):
                return why
    return None


def _public_episode(e: dict, admin: bool) -> dict:
    state = e.get("state")
    ep_err = e.get("error") or e.get("last_error")
    plain_ep_err = None
    if ep_err:
        plain_ep_err = str(ep_err) if admin else _sanitize_error(str(ep_err))
    elif state in (*ERROR_STATES, "unavailable", "paused"):
        plain_ep_err = reason(state, e.get("source"), e.get("detail"), e.get("origin"))
    return {
        "season": e.get("season"),
        "episode": e.get("episode"),
        "title": e.get("title"),
        "state": state,
        "detail": safe_detail(e.get("detail"), admin),
        "error": plain_ep_err,
        "progress": e.get("progress"),
        "queue_position": e.get("queue_position"),
        "retranslate": bool(e.get("retranslate")),
    }


def _derive_stage(status: str, episodes: list[dict]) -> str:
    if status not in ACTIVE_REQUEST_STATUSES:
        return status
    if status != IN_PROGRESS:
        return status
    states = {e.get("state") for e in episodes}
    for candidate in ("translating", "extracting", "paused", "queued"):
        if candidate in states:
            return candidate
    return IN_PROGRESS


def _derive_progress(episodes: list[dict], done: int, total: int) -> int | None:
    if total <= 0:
        return None
    pcts = [
        float(e["progress"])
        for e in episodes
        if isinstance(e.get("progress"), (int, float))
    ]
    if pcts and len(pcts) == total:
        return max(0, min(100, round(sum(pcts) / total)))
    return max(0, min(100, round((done / total) * 100)))


def public_group_shallow(rows: list[SubtitleRequest], unseen: bool = False) -> dict:
    """Shallow status projection for read-only callers (e.g. /requests badges)
    without parsing episodes_json or logs_json."""
    lead = rows[0]
    seasons = sorted({r.season for r in rows if r.season is not None})
    return {
        "id": lead.id,
        "batch_id": lead.batch_id,
        "media_type": lead.media_type,
        "title": lead.title,
        "year": lead.year,
        "season": seasons[0] if len(seasons) == 1 and not lead.batch_id else None,
        "seasons": seasons,
        "whole_show": bool(lead.batch_id),
        "status": rollup([r.status for r in rows]),
        "unseen": unseen,
    }


def public_group(
    rows: list[SubtitleRequest],
    admin: bool = False,
    unseen: bool = False,
    *,
    include_details: bool = True,
) -> dict:
    """One request — or one whole-show batch — as the page shows it."""
    lead = rows[0]
    episodes = [e for r in rows for e in json.loads(r.episodes_json or "[]")]
    counts = Counter(e.get("state") for e in episodes)
    seasons = sorted({r.season for r in rows if r.season is not None})
    finished = [r.completed_at for r in rows if r.completed_at]
    status = rollup([r.status for r in rows])
    is_active = status in ACTIVE_REQUEST_STATUSES
    done = counts["completed"] + counts["complete"] + counts["available"]
    total = len(episodes)
    whole_show = bool(lead.batch_id)
    throughput = next((_throughput(r) for r in rows if r.status in ACTIVE_REQUEST_STATUSES), None) \
        or {"reason": None, "paused_until": None}
    recent_logs = [line for r in rows for line in _logs(r)][-30:] if include_details else []
    season_counts: list[dict[str, int]] = []
    if whole_show or total > 16:
        by_season: dict[int, list[int]] = {}
        for e in episodes:
            s = e.get("season")
            if s is None:
                continue
            entry = by_season.setdefault(s, [0, 0])
            entry[1] += 1
            if e.get("state") in ("completed", "complete", "available"):
                entry[0] += 1
        season_counts = [
            {"season": s, "done": pair[0], "total": pair[1]}
            for s, pair in sorted(by_season.items())
        ]
    queue_position = (
        episodes[0].get("queue_position")
        if lead.media_type == "movie" and episodes
        else None
    )
    if include_details or (lead.media_type != "movie" and not whole_show and total <= 16):
        public_episodes = [_public_episode(e, admin) for e in episodes]
    else:
        public_episodes = []
    return {
        "id": lead.id,
        "omnisub_id": lead.omnisub_id,
        "omnisub_ids": [r.omnisub_id for r in rows if r.omnisub_id],
        "batch_id": lead.batch_id,
        "media_type": lead.media_type,
        "title": lead.title,
        "year": lead.year,
        "season": seasons[0] if len(seasons) == 1 and not lead.batch_id else None,
        "seasons": seasons,
        "whole_show": whole_show,
        "poster": lead.poster,
        "language": lead.language,
        "retranslate": lead.retranslate,
        "status": status,
        "stage": _derive_stage(status, episodes),
        "progress": _derive_progress(episodes, done, total),
        "can_cancel": is_active,
        "total": total,
        "done": done,
        "summary": {k: v for k, v in counts.items() if k},
        "season_counts": season_counts,
        "queue_position": queue_position,
        "throughput": throughput if is_active else {"reason": None, "paused_until": None},
        "error": _plain_error(rows, episodes, throughput if is_active else None, admin),
        "logs": recent_logs,
        "unseen": unseen,
        "episodes": public_episodes,
        "created_at": ensure_utc(lead.created_at).isoformat(),
        "updated_at": ensure_utc(max(r.updated_at for r in rows)).isoformat(),
        "completed_at": (
            ensure_utc(max(finished)).isoformat() if finished and not is_active else None
        ),
    }


def chat_context(rows: list[SubtitleRequest], admin: bool = False) -> str:
    """Format a subtitle request (or batch) as concise context for the AI concierge."""
    view = public_group(rows, admin=admin)
    lines = [
        f"Title: {view['title']}" + (f" ({view['year']})" if view.get("year") else ""),
        f"Type: {view['media_type']} | Status: {view['status']} | Progress: {view['done']}/{view['total']}",
    ]
    if view.get("seasons"):
        lines.append(f"Seasons: {', '.join(str(s) for s in view['seasons'])}")
    if view.get("error"):
        lines.append(f"Error/Reason: {view['error']}")
    problem_eps = [
        ep for ep in view["episodes"]
        if ep.get("state") in (*ERROR_STATES, "unavailable", "paused", "cancelled", *ACTIVE_STATES)
    ]
    if problem_eps:
        ep_parts = []
        for ep in problem_eps[:15]:
            lbl = episode_label(ep) or ep.get("title") or "Movie"
            part = f"{lbl}: {ep.get('state')}"
            if ep.get("error"):
                part += f" ({ep['error']})"
            ep_parts.append(part)
        lines.append("Episodes: " + "; ".join(ep_parts))
    if view.get("logs"):
        lines.append("Recent logs:\n" + "\n".join(view["logs"][-10:]))
    return "\n".join(lines)


def public(row: SubtitleRequest, admin: bool = False) -> dict:
    return public_group([row], admin)


def group_rows(rows: list[SubtitleRequest]) -> list[list[SubtitleRequest]]:
    """Rows (newest first) folded into batches, keeping that order."""
    groups: dict[str, list[SubtitleRequest]] = {}
    for row in rows:
        groups.setdefault(row.batch_id or f"row-{row.id}", []).append(row)
    return [sorted(g, key=lambda r: r.id or 0) for g in groups.values()]


def public_lookup(result: dict, admin: bool = False) -> dict:
    """A lookup trimmed to what the page needs: no project internals."""
    return {
        "title": result.get("title"),
        "year": result.get("year"),
        "language": result.get("language"),
        "seasons": result.get("seasons") or [],
        "summary": result.get("summary") or {},
        "episodes": [
            {
                "season": e.get("season"),
                "episode": e.get("episode"),
                "title": e.get("title"),
                "state": e.get("state"),
                "source": e.get("source"),
                "detail": safe_detail(e.get("detail"), admin),
                "progress": e.get("progress"),
                "origin": e.get("origin"),
                "retranslatable": e.get("retranslatable"),
            }
            for e in result.get("episodes") or []
        ],
    }


# Plain-English reasons for the assistant to render in the user's language.
_REASONS = {
    ("available", "omnisub"): "Greek subtitles made by this server are already next to the video.",
    ("available", "other"): "A Greek subtitle file from elsewhere is already next to the video.",
    ("available", "file"): "A Greek subtitle file is already next to the video.",
    ("available", "embedded_text"): "The video file itself already contains a Greek subtitle track.",
    ("available", "embedded_image"): (
        "The video file contains a picture-based Greek subtitle track. It works, but on "
        "some devices it makes the server convert the video."
    ),
    ("requestable", "sidecar"): "An English subtitle exists, so a Greek one can be translated from it.",
    ("requestable", "embedded"): "The English subtitle is inside the video file; it can be pulled out and translated.",
    ("requestable", "unknown"): "Can most likely be translated; the file is checked when the request is made.",
    ("unavailable", "image_subtitles_only"): (
        "The file only has picture-based subtitles, which cannot be translated automatically."
    ),
    ("unavailable", "no_subtitles"): "The file has no subtitles at all to translate from.",
    ("unavailable", "no_source_language"): "The file has subtitles, but none in English to translate from.",
    ("unavailable", "media_unreachable"): "The video file could not be read right now.",
    ("unavailable", "ffmpeg_unavailable"): "The server could not look inside this file.",
    ("unavailable", "probe_failed"): "The server could not look inside this file.",
    ("not_downloaded", None): "Not downloaded yet, so there is nothing to translate.",
    ("in_progress", None): "Greek subtitles for this are already being made.",
    ("queued", None): "Waiting in line for the translator.",
    ("extracting", None): "The English subtitle is being pulled out of the video file.",
    ("translating", None): "Being translated right now.",
    ("paused", "daily_quota"): (
        "Waiting: the translator's daily limit was reached. It continues by itself when the limit resets."
    ),
    ("failed", None): "The translation did not succeed.",
    ("errored", None): "The translation did not succeed.",
    ("cancelled", None): "This translation request was cancelled.",
    ("completed", None): "Greek subtitles are ready.",
    ("complete", None): "Greek subtitles are ready.",
}


_UNAVAILABLE_DETAIL_CODES = frozenset({
    "image_subtitles_only",
    "no_subtitles",
    "no_source_language",
    "media_unreachable",
    "ffmpeg_unavailable",
    "probe_failed",
})


def reason_code(
    state: str | None,
    source: str | None = None,
    detail: str | None = None,
    origin: str | None = None,
) -> str | None:
    """Structured diagnostic code for widget localization (mirrors `reason`)."""
    if state == "unavailable":
        if detail in _UNAVAILABLE_DETAIL_CODES:
            return f"unavailable_{detail}"
        return "unavailable_generic"
    return None


def reason(state: str | None, source: str | None, detail: str | None, origin: str | None = None) -> str | None:
    if state == "available":
        if detail in ("embedded_text", "embedded_image"):
            return _REASONS[("available", detail)]
        return _REASONS.get(("available", origin or "file")) or _REASONS[("available", "file")]
    if state == "requestable":
        return _REASONS.get(("requestable", source or "unknown"))
    if state == "unavailable":
        return _REASONS.get(("unavailable", detail)) or "There is no subtitle in this file to translate from."
    if state == "paused":
        return _REASONS[("paused", "daily_quota")]
    return _REASONS.get((state, None))


def local_time(iso: str | None) -> str | None:
    """An ISO timestamp as "HH:MM" in Greek time ("Tue 14:00" when not today)."""
    if not iso:
        return None
    try:
        moment = datetime.fromisoformat(str(iso))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    local = athens(moment)
    today = athens(datetime.now(UTC)).date()
    return local.strftime("%H:%M") if local.date() == today else local.strftime("%a %H:%M")


def athens(moment: datetime) -> datetime:
    """Greek local time without a tz database (Windows Pythons ship none).

    EU rule: UTC+3 from the last Sunday of March 01:00 UTC to the last Sunday
    of October 01:00 UTC, UTC+2 otherwise.
    """
    utc = moment.astimezone(UTC)

    def last_sunday(month: int) -> datetime:
        day = datetime(utc.year, month, 31, 1, tzinfo=UTC)
        return day - timedelta(days=(day.weekday() + 1) % 7)

    summer = last_sunday(3) <= utc < last_sunday(10)
    return (utc + timedelta(hours=3 if summer else 2)).replace(tzinfo=None)


def throughput_note_code(throughput: dict | None) -> tuple[str, dict[str, Any]] | None:
    """Structured diagnostic code and params for subtitle queue throughput notes."""
    if not throughput or not throughput.get("reason"):
        return None
    reason_key = throughput["reason"]
    if reason_key == "quota":
        paused_until = throughput.get("paused_until")
        if paused_until and local_time(paused_until):
            return ("throughput_quota_until", {"paused_until": str(paused_until)})
        return ("throughput_quota", {})
    if reason_key == "paused":
        return ("throughput_paused", {})
    if reason_key == "stopped":
        return ("throughput_stopped", {})
    return None


def throughput_note(throughput: dict | None) -> str | None:
    """Why queued episodes are not moving, in plain English for the assistant."""
    if not throughput or not throughput.get("reason"):
        return None
    reason_code, until = throughput["reason"], local_time(throughput.get("paused_until"))
    if reason_code == "quota":
        when = f" It continues by itself around {until} Greek time." if until else \
            " It continues by itself when the limit resets."
        return "The translator has used up today's limit, so queued episodes are waiting." + when
    if reason_code == "paused":
        return "The owner has paused translations for now; queued episodes wait until they are resumed."
    if reason_code == "stopped":
        return "The translator is not running right now, so queued episodes are waiting for the owner to start it."
    return None


def episode_label(entry: dict) -> str | None:
    if entry.get("season") is None or entry.get("episode") is None:
        return None
    return f"S{int(entry['season']):02d}E{int(entry['episode']):02d}"


def language_name(code: str, locale: str) -> str:
    en, el = LANGUAGE_NAMES.get(code, (code, code))
    return el if locale == "el" else en


def push_scope(rows: list[SubtitleRequest], locale: str) -> str:
    """" (σεζόν 2)", " (S01E03)", " (όλη η σειρά)" or "" for a movie."""
    lead = rows[0]
    el = locale == "el"
    if lead.media_type != "show":
        return ""
    if lead.batch_id:
        return " (όλη η σειρά)" if el else " (whole show)"
    numbers = sorted(_episode_numbers(lead))
    if len(numbers) == 1 and lead.season is not None:
        return f" (S{lead.season:02d}E{numbers[0]:02d})"
    return f" (σεζόν {lead.season})" if el else f" (season {lead.season})"


def _scope(row: SubtitleRequest, count: int, locale: str) -> str:
    if row.media_type != "show":
        return ""
    numbers = sorted(_episode_numbers(row))
    if count == 1 and len(numbers) == 1 and row.season is not None:
        return f" (S{row.season:02d}E{numbers[0]:02d})"
    if locale == "el":
        return f" (σεζόν {row.season}, {count} επεισόδια)"
    return f" (season {row.season}, {count} episodes)"


def _started(response: dict | None) -> int:
    summary = (response or {}).get("summary") or {}
    return sum(summary.get(state, 0) for state in ACTIVE_STATES)


def outcome_message(row: SubtitleRequest, response: dict | None, locale: str) -> str:
    """What the user is told once a request has been filed."""
    el = locale == "el"
    title = row.title
    if response is None:
        return (
            f"Οι υπότιτλοι για «{title}» ετοιμάζονται ήδη — την πρόοδο τη βλέπεις στη σελίδα «Υπότιτλοι»."
            if el
            else f"Subtitles for {title} are already being made — you can follow them on the Subtitles page."
        )

    summary = response.get("summary") or {}
    started = _started(response)
    if started and row.retranslate:
        scope = _scope(row, started, locale)
        return (
            f"Ξεκίνησε νέα μετάφραση για «{title}»{scope}. Οι καινούριοι υπότιτλοι θα πάρουν τη θέση "
            "των τωρινών στο Plex μόλις ετοιμαστούν, και θα σε ειδοποιήσω."
            if el
            else (
                f"A new translation of {title}{scope} has started. The new subtitles replace the "
                "current ones in Plex once ready, and you'll get a notification."
            )
        )
    if started:
        scope = _scope(row, started, locale)
        return (
            f"Ξεκίνησε η δημιουργία ελληνικών υποτίτλων για «{title}»{scope}. Θα εμφανιστούν "
            "μόνοι τους στο Plex μόλις ετοιμαστούν — συνήθως σε λίγα λεπτά ανά επεισόδιο. "
            "Την πρόοδο τη βλέπεις στη σελίδα «Υπότιτλοι»."
            if el
            else (
                f"Greek subtitles for {title}{scope} are on their way. They will appear in "
                "Plex by themselves once ready — usually a few minutes per episode. You can "
                "follow progress on the Subtitles page."
            )
        )
    if summary.get("available") and not row.retranslate:
        return (
            f"Τελικά το «{title}» έχει ήδη ελληνικούς υπότιτλους — διάλεξέ τους από το μενού υποτίτλων στο Plex."
            if el
            else f"It turns out {title} already has Greek subtitles — pick them from the subtitle menu in Plex."
        )
    if row.retranslate:
        return (
            f"Δεν μπορεί να γίνει νέα μετάφραση για «{title}»: δεν υπάρχει αγγλικός υπότιτλος για να "
            "μεταφραστεί από την αρχή. Οι τωρινοί υπότιτλοι μένουν όπως είναι."
            if el
            else (
                f"{title} can't be translated again: there is no English subtitle to start from. "
                "The current subtitles stay as they are."
            )
        )
    return (
        f"Δυστυχώς δεν βρέθηκαν υπότιτλοι στο «{title}» για να μεταφραστούν."
        if el
        else f"Unfortunately there was no subtitle in {title} to translate from."
    )


def show_outcome_message(rows: list[SubtitleRequest], responses: list[dict | None], locale: str) -> str:
    """What the user is told once a whole show has been filed."""
    el = locale == "el"
    title = rows[0].title
    started = sum(_started(r) for r in responses)
    seasons = len({r.season for r in rows})
    redo = rows[0].retranslate
    if started:
        if el:
            what = "νέα μετάφραση" if redo else "η δημιουργία ελληνικών υποτίτλων"
            return (
                f"Ξεκίνησε {what} για όλη τη σειρά «{title}» ({started} επεισόδια σε "
                f"{seasons} σεζόν). Θα πάρει λίγη ώρα — θα σε "
                "ειδοποιήσω μόλις τελειώσουν όλα. Την πρόοδο τη βλέπεις στους «Υπότιτλους»."
            )
        what = "A new translation" if redo else "Greek subtitles"
        verb = "has started" if redo else "are on their way"
        return (
            f"{what} for all of {title} {verb} ({started} episodes across {seasons} "
            f"season{'s' if seasons != 1 else ''}). It will take a while — you'll get a notification "
            "when everything is done. Progress is on the Subtitles page."
        )
    return outcome_message(rows[0], responses[0] if responses else None, locale)


_ERRORS = {
    "not_configured": (
        "Τα αιτήματα υποτίτλων δεν είναι ενεργά σε αυτόν τον server.",
        "Subtitle requests aren't enabled on this server.",
    ),
    "season_required": ("Διάλεξε σεζόν.", "Please choose a season."),
    "single_season_required": ("Διάλεξε μία σεζόν για συγκεκριμένα επεισόδια.", "Please choose a single season when selecting specific episodes."),
    "not_in_library": (
        "Αυτός ο τίτλος δεν υπάρχει στον server.",
        "That title isn't on the server.",
    ),
    "no_episodes": (
        "Δεν βρέθηκαν κατεβασμένα επεισόδια για αυτή την επιλογή.",
        "No downloaded episodes matched that selection.",
    ),
    "nothing_to_do": (
        "Όλα τα κατεβασμένα επεισόδια έχουν ήδη ελληνικούς υπότιτλους.",
        "Every downloaded episode already has Greek subtitles.",
    ),
    "too_many_episodes": (
        "Πάρα πολλά επεισόδια σε ένα αίτημα (όριο {limit}). Διάλεξε λιγότερα.",
        "Too many episodes in one request (limit {limit}). Please pick fewer.",
    ),
    "unreachable": (
        "Η υπηρεσία υποτίτλων δεν απαντά αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο.",
        "The subtitle service isn't responding right now. Please try again shortly.",
    ),
    "maintenance": (
        "Η υπηρεσία υποτίτλων βρίσκεται προσωρινά σε συντήρηση. Δοκίμασε ξανά σε λίγο.",
        "The subtitle service is temporarily in maintenance mode. Please try again shortly.",
    ),
    "no_target": (
        "Δεν υπάρχει αρχείο ελληνικών υποτίτλων δίπλα στο βίντεο για να διορθωθεί.",
        "There's no Greek subtitle file next to the video to fix.",
    ),
    "not_downloaded": (
        "Αυτό το επεισόδιο δεν έχει κατέβει ακόμα.",
        "That episode isn't downloaded yet.",
    ),
    "media_unreachable": (
        "Το αρχείο του βίντεο δεν είναι προσβάσιμο αυτή τη στιγμή. Δοκίμασε ξανά σε λίγο.",
        "The video file can't be reached right now. Please try again shortly.",
    ),
    "bad_offset": (
        "Η μετατόπιση πρέπει να είναι μέχρι 60 δευτερόλεπτα.",
        "The shift must be at most 60 seconds.",
    ),
    "already_finished": (
        "Αυτό το αίτημα έχει ήδη ολοκληρωθεί και δεν μπορεί να ακυρωθεί.",
        "This request has already finished and cannot be cancelled.",
    ),
    "unauthorized": (
        "Η υπηρεσία υποτίτλων απέρριψε τη σύνδεση (λάθος API key). Ενημέρωσε τον διαχειριστή.",
        "The subtitle service rejected authentication (check API key). Please notify the owner.",
    ),
    "bad_response": (
        "Η υπηρεσία υποτίτλων έστειλε μη έγκυρη απάντηση. Δοκίμασε ξανά σε λίγο.",
        "The subtitle service returned an invalid response. Please try again shortly.",
    ),
}
_GENERIC_ERROR = (
    "Κάτι πήγε στραβά με το αίτημα υποτίτλων. Δοκίμασε ξανά.",
    "Something went wrong with the subtitle request. Please try again.",
)


def error_message(code: str, locale: str, extra: dict | None = None) -> str:
    el_text, en_text = _ERRORS.get(code, _GENERIC_ERROR)
    template = el_text if locale == "el" else en_text
    try:
        return template.format(**{"limit": "?", **(extra or {})})
    except (KeyError, IndexError, ValueError):
        return template


def format_offset(ms: int, locale: str) -> str:
    """1500 -> "1,5 δευτ." / "1.5 s"."""
    seconds = abs(ms) / 1000
    text = f"{seconds:.1f}".rstrip("0").rstrip(".") if seconds % 1 else f"{int(seconds)}"
    return f"{text.replace('.', ',')} δευτ." if locale == "el" else f"{text} s"
