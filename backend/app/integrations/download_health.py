"""Why a download is stuck, phrased for someone who will never read a log.

Radarr and Sonarr already know most of the answer: a queue record carries
`statusMessages` such as "Not enough free space" or "No files found are
eligible for import". They just say it in operator language — and, worse, the
hub was filtering those records out of the user's view entirely, so a download
that failed to import simply vanished instead of explaining itself.

This module collapses both halves of the picture (the *arr queue record and the
qBittorrent torrent) into one of a small set of reason codes. The UI renders
localized copy for each code; the agent gets the plain-English sentence.

Two kinds of failure are treated differently on purpose:

* **Hard** — *arr itself reports the problem (no disk space, import rejected,
  download client unreachable). These never clear on their own, so they are
  reported the moment they are seen.
* **Soft** — inferred from torrent state (no seeds, stalled, no metadata).
  These routinely clear within minutes, so they are only reported after a grace
  period. `_tracker` remembers when each one was first observed; it lives in
  process memory, which is enough, because a restart at worst re-arms a timer.
"""

from __future__ import annotations

import math
import re
import time
from datetime import UTC, datetime
from typing import Any

# --- Reason codes -----------------------------------------------------------
# Kept short and stable: they are the contract between the API, the i18n
# catalogue in the frontend, and the agent's prompt.

NO_SPACE = "no_space"
IMPORT_FAILED = "import_failed"
IMPORT_STUCK = "import_stuck"
PERMISSIONS = "permissions"
NO_SEEDS = "no_seeds"
STALLED = "stalled"
NO_METADATA = "no_metadata"
DOWNLOAD_ERROR = "download_error"
CLIENT_OFFLINE = "client_offline"
PAUSED = "paused"
UNKNOWN = "unknown"

#: Plain-English explanation per reason. The frontend localizes from the code
#: instead of using these; they exist so the agent can explain the problem in
#: whatever language the user is speaking.
REASON_TEXT: dict[str, str] = {
    NO_SPACE: (
        "The server has run out of storage space, so the finished file cannot be "
        "moved into the library. Only the server owner can free up space."
    ),
    IMPORT_FAILED: (
        "The file finished downloading but the server refused to add it to the "
        "library — usually a bad or mislabelled release. The owner needs to "
        "replace it with a different copy."
    ),
    IMPORT_STUCK: (
        "The file finished downloading but has been waiting to be added to the "
        "library for a long time. It needs a nudge from the owner."
    ),
    PERMISSIONS: (
        "The server is not allowed to move the finished file into the library "
        "(a file-permissions problem). Only the owner can fix this."
    ),
    NO_SEEDS: (
        "Nobody is sharing this file right now, so there is nothing to download "
        "from. The owner can look for a different copy."
    ),
    STALLED: (
        "The download has connections but no data is coming through. It may "
        "recover on its own; if not, the owner can restart it."
    ),
    NO_METADATA: (
        "The download never started properly — the server could not get the "
        "file list from the source."
    ),
    DOWNLOAD_ERROR: (
        "The download client reported an error for this item, or its files went "
        "missing on disk."
    ),
    CLIENT_OFFLINE: (
        "The download client is unreachable, so nothing can progress until the "
        "owner brings it back up."
    ),
    PAUSED: "This download is paused and will not progress until it is resumed.",
    UNKNOWN: (
        "The server flagged a problem with this download but did not say what it "
        "was. The owner will need to look at it."
    ),
}

#: How long a soft failure must persist before it is reported, in seconds.
#: Hard failures are absent from this map and therefore report immediately.
GRACE_SECONDS: dict[str, int] = {
    NO_SEEDS: 900,        # 15 min — a fresh torrent often finds peers late
    STALLED: 1800,        # 30 min
    NO_METADATA: 600,     # 10 min
    IMPORT_STUCK: 1800,   # 30 min — normal imports finish in seconds
    PAUSED: 600,
}

#: Reasons the user can do nothing about; the UI turns these into a prompt to
#: contact the owner rather than a "try again later".
NEEDS_OWNER = {
    NO_SPACE,
    IMPORT_FAILED,
    IMPORT_STUCK,
    PERMISSIONS,
    NO_SEEDS,
    DOWNLOAD_ERROR,
    CLIENT_OFFLINE,
    PAUSED,
    UNKNOWN,
}

#: Severity order from worst (lowest rank) to mildest. Immediate hard failures
#: always outrank grace-buffered soft failures so a hard failure on one episode
#: of a season pack is never hidden behind a grace-suppressed soft reason.
REASON_SEVERITY: dict[str, int] = {
    NO_SPACE: 0,
    PERMISSIONS: 1,
    CLIENT_OFFLINE: 2,
    IMPORT_FAILED: 3,
    DOWNLOAD_ERROR: 4,
    UNKNOWN: 5,
    NO_SEEDS: 6,
    STALLED: 7,
    NO_METADATA: 8,
    PAUSED: 9,
    IMPORT_STUCK: 10,
}


def reason_severity(reason: str | None) -> int:
    """Return a numeric severity rank for `reason` (lower is more severe)."""
    if reason is None:
        return len(REASON_SEVERITY) + 1
    return REASON_SEVERITY.get(reason, REASON_SEVERITY[UNKNOWN])

# --- *arr message classification --------------------------------------------
# Ordered most-specific first: "not enough free space to import" must match
# NO_SPACE, not the broader import-failure pattern below it.

_MESSAGE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (NO_SPACE, re.compile(
        r"not enough (?:free )?(?:disk )?space|no space left|insufficient (?:disk )?space|"
        r"disk (?:is )?full|out of (?:disk )?space",
        re.IGNORECASE,
    )),
    (PERMISSIONS, re.compile(
        r"access to the path .* is denied|permission denied|unauthorizedaccess|"
        r"is denied\b|not writable|read-?only file system",
        re.IGNORECASE,
    )),
    (CLIENT_OFFLINE, re.compile(
        r"unable to communicate with|download client is unavailable|"
        r"download client .*(?:unavailable|offline|not responding)|"
        r"remote path mapping|does not exist or is not accessible",
        re.IGNORECASE,
    )),
    (DOWNLOAD_ERROR, re.compile(
        r"is reporting an error|torrent .*(?:missing files|error)|missing files|"
        r"download client reported",
        re.IGNORECASE,
    )),
    (NO_SEEDS, re.compile(
        r"stalled with no connections|no connections|no seeders|has no seeds",
        re.IGNORECASE,
    )),
    (IMPORT_FAILED, re.compile(
        r"no files (?:found are )?eligible for import|"
        r"(?:one or more (?:episodes|movies) expected|were not imported)|"
        r"import(?:ed|ing)? failed|unable to (?:import|parse|move|determine)|"
        r"not an upgrade|sample\b|invalid video file|"
        r"could not find .*(?:series|movie|episode)|manual import|"
        r"matched to .* by id|found matching .* via grab history",
        re.IGNORECASE,
    )),
]

#: *arr `trackedDownloadState` values that mean the download itself is done but
#: the library step has not completed.
_IMPORT_STATES = {"importpending", "importing", "importblocked", "importfailed"}
_FAILED_STATES = {"importfailed", "failed", "failedpending", "importblocked"}


def _arr_messages(record: dict) -> list[str]:
    """Flatten a queue record's error text into a list of message strings."""
    out: list[str] = []
    if error := record.get("errorMessage"):
        out.append(str(error))
    for entry in record.get("statusMessages") or []:
        if not isinstance(entry, dict):
            if entry:
                out.append(str(entry))
            continue
        if title := entry.get("title"):
            out.append(str(title))
        for message in entry.get("messages") or []:
            if message:
                out.append(str(message))
    return [m.strip() for m in out if m and m.strip()]


def _classify_messages(messages: list[str]) -> tuple[str, str] | None:
    """Return (reason, matching message) for the first message we recognize."""
    for reason, pattern in _MESSAGE_PATTERNS:
        for message in messages:
            if pattern.search(message):
                return reason, message
    return None


def diagnose_arr_record(record: dict | None) -> tuple[str, str | None] | None:
    """Classify a Radarr/Sonarr queue record. Returns (reason, raw detail).

    Returns None when the record looks healthy — actively downloading, queued,
    or importing without complaint.
    """
    if not record:
        return None

    messages = _arr_messages(record)
    status = str(record.get("status") or "").strip().lower()
    tracked_state = str(record.get("trackedDownloadState") or "").strip().lower()
    tracked_status = str(record.get("trackedDownloadStatus") or "").strip().lower()

    if classified := _classify_messages(messages):
        return classified

    # No message we recognize — fall back to the state fields.
    if status == "downloadclientunavailable":
        return CLIENT_OFFLINE, messages[0] if messages else None
    if tracked_state in _FAILED_STATES:
        return IMPORT_FAILED, messages[0] if messages else None
    if status in {"failed", "error"}:
        return DOWNLOAD_ERROR, messages[0] if messages else None
    if status == "paused":
        return PAUSED, messages[0] if messages else None
    if tracked_status in {"warning", "error"}:
        return UNKNOWN, messages[0] if messages else None

    # Downloaded, waiting on the library step. Only a problem if it persists,
    # which the grace period in `diagnose` decides.
    if tracked_state in _IMPORT_STATES:
        return IMPORT_STUCK, messages[0] if messages else None

    return None


def select_worst_arr_record(records: list[dict]) -> dict:
    """Pick the queue record with the most severe Arr diagnosis, or `records[0]`."""
    return min(
        records,
        key=lambda r: reason_severity((diagnose_arr_record(r) or (None, None))[0]),
    )


def diagnose_torrent(torrent: dict | None) -> tuple[str, str | None] | None:
    """Classify a parsed qBittorrent torrent (the shape `_parse_torrent` returns)."""
    if not torrent:
        return None

    state = str(torrent.get("state") or "")
    raw_state = str(torrent.get("raw_state") or "")
    progress = float(torrent.get("progress") or 0)

    if state == "error" or raw_state == "missingFiles":
        return DOWNLOAD_ERROR, raw_state or state
    if progress >= 100.0:
        # Complete torrents are the *arr record's problem, not the client's.
        return None
    if raw_state in {"metaDL", "forcedMetaDL"}:
        return NO_METADATA, raw_state
    if state == "stalled":
        seeds = int(torrent.get("seeds") or 0)
        peers = int(torrent.get("peers") or 0)
        return (NO_SEEDS if seeds <= 0 and peers <= 0 else STALLED), raw_state
    if state == "paused":
        return PAUSED, raw_state

    return None


# --- Grace-period tracking --------------------------------------------------


def _parse_timestamp(value: Any) -> float | None:
    """Parse a positive Unix epoch or ISO-8601 timestamp into UTC epoch seconds."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        return ts if math.isfinite(ts) and ts > 0 else None
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        try:
            dt = datetime.fromisoformat(raw)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            ts = dt.timestamp()
            return ts if math.isfinite(ts) and ts > 0 else None
        except ValueError:
            pass
        try:
            ts = float(raw)
            return ts if math.isfinite(ts) and ts > 0 else None
        except ValueError:
            return None
    return None


def _anchor_timestamp(
    reason: str,
    torrent: dict | None,
    arr_record: dict | None = None,
) -> float | None:
    """Pick the upstream wall-clock timestamp marking when `reason` began."""
    del arr_record  # Arr `added` is grab time, never a valid import-start anchor.
    if reason in {STALLED, NO_SEEDS, PAUSED}:
        return _parse_timestamp((torrent or {}).get("last_activity"))
    if reason == NO_METADATA:
        return _parse_timestamp((torrent or {}).get("added_on"))
    if reason == IMPORT_STUCK:
        return _parse_timestamp((torrent or {}).get("completion_on"))
    return None


def _initial_elapsed_and_anchored(
    reason: str,
    torrent: dict | None,
    arr_record: dict | None,
    *,
    wall_now: float | None = None,
) -> tuple[float, bool]:
    """Return `(initial_elapsed_seconds, has_valid_anchor)` from upstream timestamps."""
    anchor = _anchor_timestamp(reason, torrent, arr_record)
    if anchor is None:
        return 0.0, False
    now_wall = time.time() if wall_now is None else wall_now
    if anchor > now_wall:
        return 0.0, False
    return max(0.0, now_wall - anchor), True


_SOURCE_ARR = "arr"
_SOURCE_TORRENT = "torrent"


class _StuckTracker:
    """Remembers when each item was first seen in its current failing state.

    Keyed by a caller-supplied identity (torrent hash, or the *arr download id,
    or the title as a last resort). Entries not refreshed within `_TTL` are
    dropped so a finished download does not leak memory or, worse, come back
    later already "stuck for 3 hours".
    """

    #: How long after the last sighting an entry is forgotten. Pruning on last
    #: sighting rather than first is what lets a genuinely long-stuck item keep
    #: accumulating time instead of resetting to zero every few hours.
    _TTL = 6 * 3600

    #: How often to sweep. Pruning on every observation would be O(n) per
    #: stuck download per poll for no benefit; entries are cheap and the TTL
    #: is six hours.
    _PRUNE_EVERY = 300.0

    def __init__(self) -> None:
        # identity -> (reason, first_seen, last_seen)
        self._seen: dict[str, tuple[str, float, float]] = {}
        # identity -> diagnostic source ("arr" | "torrent")
        self._sources: dict[str, str] = {}
        # identity -> True when first_seen was seeded from an upstream anchor timestamp
        self._anchored: dict[str, bool] = {}
        self._last_prune = time.monotonic()

    def observe(
        self,
        identity: str,
        reason: str,
        *,
        now: float | None = None,
        initial_elapsed: float = 0.0,
        source: str | None = None,
        anchored: bool = False,
    ) -> float:
        """Record this identity as failing for `reason`; return seconds elapsed."""
        moment = time.monotonic() if now is None else now
        # Nothing used to call `prune`, so `_seen` grew for the life of the
        # process — one entry per download identity ever seen failing, never
        # released. The TTL this class documents was never actually applied.
        if moment - self._last_prune > self._PRUNE_EVERY:
            self._last_prune = moment
            self.prune(now=moment)
        seed = (
            max(0.0, float(initial_elapsed))
            if initial_elapsed and math.isfinite(float(initial_elapsed))
            else 0.0
        )
        previous = self._seen.get(identity)
        if previous is None or previous[0] != reason:
            first_seen = moment - seed
            self._seen[identity] = (reason, first_seen, moment)
            if source is not None:
                self._sources[identity] = source
            else:
                self._sources.pop(identity, None)
            self._anchored[identity] = bool(anchored)
            return seed
        first_seen = previous[1]
        if anchored and not self._anchored.get(identity, False):
            # Upgrade an observation-started timer when a later poll supplies
            # a valid upstream anchor timestamp (e.g. torrent completion_on).
            first_seen = min(first_seen, moment - seed)
            self._anchored[identity] = True
        self._seen[identity] = (previous[0], first_seen, moment)
        if source is not None:
            self._sources[identity] = source
        return max(0.0, moment - first_seen)

    def clear(self, identity: str, *, source: str | None = None) -> None:
        if source is not None and self._sources.get(identity) != source:
            return
        self._seen.pop(identity, None)
        self._sources.pop(identity, None)
        self._anchored.pop(identity, None)

    def prune(self, *, now: float | None = None) -> None:
        moment = time.monotonic() if now is None else now
        stale = [k for k, (_, _, last) in self._seen.items() if moment - last > self._TTL]
        for key in stale:
            self._seen.pop(key, None)
            self._sources.pop(key, None)
            self._anchored.pop(key, None)

    def reset(self) -> None:
        self._seen.clear()
        self._sources.clear()
        self._anchored.clear()


_tracker = _StuckTracker()
_IDENTITY_NORM_RE = re.compile(r"[^\w]+")


def queue_record_identity(
    record: dict[str, Any],
    media_type: str,
    *,
    torrent: dict[str, Any] | None = None,
    fallback_title: str | None = None,
) -> str:
    """Return the stable `_StuckTracker` identity key for an Arr queue record.

    Shared across `downloads.py`, `arr.py`, and `requests.py` so soft-failure
    grace periods (like `import_stuck`) accumulate against the same key
    regardless of which code path inspects the queue first.
    """
    torrent_hash = str((torrent or {}).get("hash") or "").strip().lower()
    if torrent_hash:
        return torrent_hash

    download_id = str(record.get("downloadId") or "").strip().lower()
    if download_id:
        return download_id

    record_id = record.get("id")
    if record_id is not None and not isinstance(record_id, bool):
        id_text = str(record_id).strip()
        if id_text:
            return f"{media_type}:queue:{id_text}"

    entity_title = (
        (record.get("movie") or {}).get("title")
        or (record.get("series") or {}).get("title")
    )
    raw_title = str(record.get("title") or fallback_title or entity_title or "Unknown")
    norm = _IDENTITY_NORM_RE.sub(" ", raw_title.lower()).strip()
    return f"{media_type}:{norm}"


def diagnose(
    *,
    identity: str,
    torrent: dict | None = None,
    arr_record: dict | None = None,
) -> dict[str, Any] | None:
    """Combine both sources into one verdict, or None if nothing is wrong.

    `identity` must be stable across polls for the same download — the grace
    period is measured against it.

    When both sources report a problem, the more severe verdict (lower
    `reason_severity()`) wins so an immediate hard client failure is never
    shadowed by a grace-buffered soft *arr state. Ties go to *arr because its
    operator messages are more specific.
    """
    arr_verdict = diagnose_arr_record(arr_record)
    torrent_verdict = diagnose_torrent(torrent)

    if arr_verdict is not None and torrent_verdict is not None:
        if reason_severity(torrent_verdict[0]) < reason_severity(arr_verdict[0]):
            verdict = torrent_verdict
            source = _SOURCE_TORRENT
        else:
            verdict = arr_verdict
            source = _SOURCE_ARR
    elif arr_verdict is not None:
        verdict = arr_verdict
        source = _SOURCE_ARR
    elif torrent_verdict is not None:
        verdict = torrent_verdict
        source = _SOURCE_TORRENT
    else:
        has_arr = bool(arr_record)
        has_torrent = bool(torrent)
        if has_arr and has_torrent:
            _tracker.clear(identity)
        elif has_arr:
            _tracker.clear(identity, source=_SOURCE_ARR)
        elif has_torrent:
            _tracker.clear(identity, source=_SOURCE_TORRENT)
        return None

    reason, detail = verdict
    initial_elapsed, anchored = _initial_elapsed_and_anchored(reason, torrent, arr_record)
    elapsed = _tracker.observe(
        identity,
        reason,
        initial_elapsed=initial_elapsed,
        source=source,
        anchored=anchored,
    )

    grace = GRACE_SECONDS.get(reason, 0)
    if elapsed < grace:
        # Real, but too young to bother anyone with.
        return None

    return {
        "reason": reason,
        "message": REASON_TEXT.get(reason, REASON_TEXT[UNKNOWN]),
        "needs_owner": reason in NEEDS_OWNER,
        "stuck_for_seconds": int(elapsed),
        "detail": detail,
    }
