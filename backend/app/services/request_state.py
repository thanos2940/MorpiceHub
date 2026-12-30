"""Canonical server-side request state derivation and live-speed presence.

Computes a single prioritized `derived_state` for every media request item so
Requests, Admin, Pulse, and Chat describe every item identically:

    stuck / failed > held > downloading > searching > missing_subtitles > available

Also computes `has_live_speed` so unknown/missing download speed telemetry is
never conflated with an idle `0 B/s` download.
"""

from __future__ import annotations

from typing import Any

DERIVED_STATE_PRIORITY: tuple[str, ...] = (
    "stuck",
    "failed",
    "held",
    "downloading",
    "searching",
    "missing_subtitles",
    "available",
    "cancelled",
)

_DOWNLOADING_STATUSES = frozenset({"downloading", "importing", "moving", "checking", "queued"})
_FAILED_STATUSES = frozenset({"error", "failed", "rejected"})
_HELD_STATUSES = frozenset({"held", "pending_approval", "awaiting_approval"})
_SEARCHING_STATUSES = frozenset({"searching", "requested", "submitted", "unmonitored", "pending", "processing"})
_AVAILABLE_STATUSES = frozenset({"available", "completed", "partial"})


def compute_has_live_speed(
    row: dict[str, Any],
    live: dict[str, Any] | None = None,
) -> bool:
    """Return True only when a concrete live download speed measurement is present.

    Distinguishes an explicit `0 B/s` reading from qBittorrent (`True`) from
    unknown/missing speed telemetry (`False`, e.g. *arr-only queue record with
    `download_speed=None`).
    """
    sources = (live, row) if isinstance(live, dict) else (row,)
    for src in sources:
        if not isinstance(src, dict):
            continue
        if "has_live_speed" in src and isinstance(src["has_live_speed"], bool):
            return src["has_live_speed"]
        bps = src.get("download_speed_bps")
        if isinstance(bps, (int, float)) and not isinstance(bps, bool):
            return True
        speed = src.get("download_speed")
        if isinstance(speed, (int, float)) and not isinstance(speed, bool):
            return True
        if isinstance(speed, str) and speed.strip():
            return True
    return False


def _extract_progress(row: dict[str, Any], live: dict[str, Any] | None) -> float | None:
    for src in ((live, row) if isinstance(live, dict) else (row,)):
        val = src.get("progress") if isinstance(src, dict) else None
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return round(max(0.0, min(100.0, float(val))), 1)
    return None


def derive_request_state(
    row: dict[str, Any],
    live: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Derive the single canonical state `{code, params}` for a request row.

    Priority order:
      1. `stuck` (hard/soft download problem) or `failed` (error/rejected)
      2. `held` (awaiting approval / quota hold)
      3. `downloading` (active download, queued, importing, moving, checking)
      4. `searching` (requested/submitted/unmonitored, awaiting download)
      5. `missing_subtitles` (only once available and subtitles are missing)
      6. `available` (completed / partial / has_file)
      7. `cancelled` (explicitly cancelled)
    """
    merged_live = live if isinstance(live, dict) else {}
    status = str(merged_live.get("status") or row.get("status") or "").strip().lower()
    stuck = bool(merged_live.get("stuck") or row.get("stuck") or status == "stuck")
    stuck_reason = merged_live.get("stuck_reason") or row.get("stuck_reason")
    needs_owner = bool(merged_live.get("needs_owner") or row.get("needs_owner"))
    held_reason = row.get("held_reason") or merged_live.get("held_reason")
    progress = _extract_progress(row, merged_live)
    eta = merged_live.get("eta") if merged_live.get("eta") is not None else row.get("eta")
    has_live_speed = compute_has_live_speed(row, merged_live)
    download_speed = (
        merged_live.get("download_speed")
        if merged_live.get("download_speed") is not None
        else row.get("download_speed")
    )
    has_file = bool(row.get("has_file") or merged_live.get("has_file"))
    is_available = status in _AVAILABLE_STATUSES or has_file

    # 1. Stuck / Failed
    if stuck or stuck_reason:
        params: dict[str, Any] = {
            "reason": stuck_reason or "unknown",
            "needs_owner": needs_owner,
        }
        stuck_for = merged_live.get("stuck_for_seconds")
        if stuck_for is None:
            stuck_for = row.get("stuck_for_seconds")
        if isinstance(stuck_for, (int, float)):
            params["stuck_for_seconds"] = int(stuck_for)
        if progress is not None:
            params["progress"] = progress
        return {"code": "stuck", "params": params}

    if status in _FAILED_STATUSES:
        params = {}
        err = row.get("error") or held_reason
        if err:
            params["reason"] = str(err)
        return {"code": "failed", "params": params}

    # Explicit cancellation (unless a live download/stuck signal took priority above)
    if status == "cancelled":
        return {"code": "cancelled", "params": {}}

    # 2. Held (pending approval / quota hold)
    if held_reason or status in _HELD_STATUSES:
        params = {}
        if held_reason:
            params["reason"] = str(held_reason)
        return {"code": "held", "params": params}

    # 3. Downloading (includes importing / moving / checking / queued)
    if status in _DOWNLOADING_STATUSES or (
        not is_available and progress is not None and progress > 0.0
    ):
        params = {
            "substate": status if status in _DOWNLOADING_STATUSES else "downloading",
            "has_live_speed": has_live_speed,
        }
        if progress is not None:
            params["progress"] = progress
        if eta is not None:
            params["eta"] = eta
        if has_live_speed and download_speed is not None:
            params["download_speed"] = download_speed
        return {"code": "downloading", "params": params}

    # 4. Searching (not yet available, not actively downloading)
    if not is_available and (status in _SEARCHING_STATUSES or not status):
        params = {
            "in_library": bool(row.get("in_library")),
        }
        monitored = row.get("monitored")
        if monitored is not None:
            params["monitored"] = bool(monitored)
        return {"code": "searching", "params": params}

    # 5. Missing subtitles (strictly only once the title is available)
    if is_available and bool(row.get("missing_subtitles") or row.get("subtitles_missing")):
        params = {"language": str(row.get("subtitle_language") or "el")}
        if status == "partial":
            params["partial"] = True
        return {"code": "missing_subtitles", "params": params}

    # 6. Available
    if is_available:
        params = {"partial": status == "partial"}
        return {"code": "available", "params": params}

    # Safe neutral fallback
    return {"code": "searching", "params": {}}


def enrich_request_item_state(
    item: dict[str, Any],
    live: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Attach `has_live_speed` and `derived_state` to a request item dict in-place."""
    item["has_live_speed"] = compute_has_live_speed(item, live)
    item["derived_state"] = derive_request_state(item, live)
    return item
