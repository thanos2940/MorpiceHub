"""Tests for canonical server-side derive_request_state and has_live_speed."""

from __future__ import annotations

import pytest

from app.services.request_state import (
    compute_has_live_speed,
    derive_request_state,
    enrich_request_item_state,
)


def test_priority_stuck_outranks_held_downloading_and_available():
    state = derive_request_state(
        {
            "status": "downloading",
            "stuck": True,
            "stuck_reason": "no_space",
            "needs_owner": True,
            "held_reason": "approval_pending",
            "has_file": True,
            "progress": 99.0,
        }
    )
    assert state["code"] == "stuck"
    assert state["params"]["reason"] == "no_space"
    assert state["params"]["needs_owner"] is True
    assert state["params"]["progress"] == 99.0


def test_priority_failed_outranks_held():
    state = derive_request_state(
        {"status": "failed", "error": "upstream_rejected", "held_reason": "quota"}
    )
    assert state["code"] == "failed"
    assert state["params"]["reason"] == "upstream_rejected"


def test_priority_held_outranks_downloading_and_searching():
    state = derive_request_state(
        {"status": "downloading", "held_reason": "awaiting_owner_approval", "progress": 10.0}
    )
    assert state["code"] == "held"
    assert state["params"]["reason"] == "awaiting_owner_approval"


def test_priority_downloading_preserves_substate_and_has_live_speed():
    # Unknown speed (Arr-only queue record, download_speed=None) -> has_live_speed=False
    arr_only = derive_request_state(
        {"status": "downloading", "progress": 42.5, "download_speed": None, "eta": "12m"}
    )
    assert arr_only["code"] == "downloading"
    assert arr_only["params"]["has_live_speed"] is False
    assert arr_only["params"]["progress"] == 42.5
    assert "download_speed" not in arr_only["params"]

    # Explicit 0 B/s from qBittorrent -> has_live_speed=True
    qbit_idle = derive_request_state(
        {"status": "downloading", "progress": 42.5, "download_speed": "0 B/s"}
    )
    assert qbit_idle["code"] == "downloading"
    assert qbit_idle["params"]["has_live_speed"] is True
    assert qbit_idle["params"]["download_speed"] == "0 B/s"

    # Moving / checking / importing / queued all map to downloading with substate
    for sub in ("importing", "moving", "checking", "queued"):
        s = derive_request_state({"status": sub, "progress": 100.0})
        assert s["code"] == "downloading"
        assert s["params"]["substate"] == sub


def test_priority_searching_and_unmonitored():
    s = derive_request_state(
        {"status": "unmonitored", "monitored": False, "in_library": True}
    )
    assert s["code"] == "searching"
    assert s["params"]["monitored"] is False
    assert s["params"]["in_library"] is True


def test_missing_subtitles_only_applies_once_available():
    # Not available yet -> searching, NOT missing_subtitles
    searching = derive_request_state(
        {"status": "requested", "has_file": False, "missing_subtitles": True}
    )
    assert searching["code"] == "searching"

    # Available + missing_subtitles -> missing_subtitles
    avail_missing = derive_request_state(
        {"status": "completed", "has_file": True, "missing_subtitles": True}
    )
    assert avail_missing["code"] == "missing_subtitles"
    assert avail_missing["params"]["language"] == "el"

    # Available without missing_subtitles -> available
    avail = derive_request_state({"status": "completed", "has_file": True})
    assert avail["code"] == "available"
    assert avail["params"]["partial"] is False

    partial = derive_request_state({"status": "partial", "has_file": True})
    assert partial["code"] == "available"
    assert partial["params"]["partial"] is True


def test_cancelled_and_live_overlay_and_enrich():
    assert derive_request_state({"status": "cancelled"})["code"] == "cancelled"

    row = {"id": "audit-1", "status": "requested", "download_speed": None}
    live = {"status": "downloading", "progress": 55.0, "download_speed": "8.4 MB/s"}
    assert compute_has_live_speed(row) is False
    assert compute_has_live_speed(row, live) is True

    enrich_request_item_state(row, live)
    assert row["has_live_speed"] is True
    assert row["derived_state"]["code"] == "downloading"
    assert row["derived_state"]["params"]["progress"] == 55.0
