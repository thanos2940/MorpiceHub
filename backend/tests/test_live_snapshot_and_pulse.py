"""Tests for Single Live-State Collector (`live_snapshot.py`) and Unified `GET /api/pulse`."""

from __future__ import annotations

import time
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.qbittorrent import qbittorrent
from app.models import Escalation, RequestAudit, Role, SubtitleRequest, User
from app.services.live_snapshot import (
    LiveStateCollector,
    LiveStateSnapshot,
    SourceSnapshot,
    filter_user_live_state,
    live_collector,
)


@pytest.mark.asyncio
async def test_live_collector_delta_merge_and_retains_last_value_on_error(
    monkeypatch: pytest.MonkeyPatch,
):
    """Collector uses sync/maindata?rid= delta merge and never wipes value on error."""
    collector = LiveStateCollector()
    collector.note_viewer_activity()

    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rk")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)

    sync_calls: list[int] = []

    async def fake_request_qb(method: str, path: str, *, params: dict | None = None, **_kw: Any):
        assert path == "/api/v2/sync/maindata"
        rid = int((params or {}).get("rid", 0))
        sync_calls.append(rid)
        if rid == 0:
            return {
                "rid": 1,
                "full_update": True,
                "torrents": {
                    "aaa111": {
                        "name": "Dune.2021.1080p",
                        "state": "downloading",
                        "progress": 0.4,
                        "dlspeed": 2_000_000,
                        "eta": 300,
                    }
                },
            }
        return {
            "rid": 2,
            "torrents": {
                "aaa111": {"progress": 0.75, "dlspeed": 4_000_000},
            },
        }

    async def fake_radarr_queue():
        return [
            {
                "id": 7,
                "title": "Dune",
                "downloadId": "AAA111",
                "size": 1000,
                "sizeleft": 600,
                "movie": {"title": "Dune", "tags": [10]},
            }
        ]

    async def fake_radarr_tags():
        return [{"id": 10, "label": "alice"}]

    monkeypatch.setattr(qbittorrent, "request_qb", fake_request_qb)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_tags", fake_radarr_tags)

    snap1 = await collector.refresh_once(force=True)
    assert collector.is_warm() is True
    assert sync_calls == [0]
    assert len(snap1.torrents.value) == 1
    assert snap1.torrents.value[0]["progress"] == 40.0
    assert snap1.torrents.as_of is not None
    assert snap1.torrents.error is None

    # Second refresh merges incremental delta rid=1 -> progress becomes 75.0
    snap2 = await collector.refresh_once(force=True)
    assert sync_calls == [0, 1]
    assert snap2.torrents.value[0]["progress"] == 75.0

    # Now simulate upstream failure on Radarr queue -> MUST retain last known value + as_of!
    async def fail_radarr_queue():
        raise IntegrationError("radarr", "HTTP 503", status_code=503)

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    snap3 = await collector.refresh_once(force=True)
    assert len(snap3.radarr_queue.value) == 1
    assert snap3.radarr_queue.value[0]["id"] == 7
    assert snap3.radarr_queue.as_of == snap2.radarr_queue.as_of
    assert snap3.radarr_queue.error is not None


def test_filter_user_live_state_isolates_members_from_each_other():
    """Regular users only see their own tagged queue & torrent downloads; admins see all."""
    snap = LiveStateSnapshot(
        torrents=SourceSnapshot(
            value=(
                {"hash": "h-alice", "name": "Alice.Movie", "state": "downloading", "progress": 50.0},
                {"hash": "h-bob", "name": "Bob.Movie", "state": "downloading", "progress": 20.0},
            ),
            as_of=time.time(),
            initialized=True,
        ),
        radarr_queue=SourceSnapshot(
            value=(
                {"id": 1, "downloadId": "H-ALICE", "movie": {"title": "Alice Movie", "tags": [1]}},
                {"id": 2, "downloadId": "H-BOB", "movie": {"title": "Bob Movie", "tags": [2]}},
            ),
            as_of=time.time(),
            initialized=True,
        ),
        sonarr_queue=SourceSnapshot(value=(), as_of=time.time(), initialized=True),
        radarr_tags=SourceSnapshot(
            value=({"id": 1, "label": "alice"}, {"id": 2, "label": "bob"}),
            as_of=time.time(),
            initialized=True,
        ),
        sonarr_tags=SourceSnapshot(value=(), as_of=time.time(), initialized=True),
    )

    alice_dl, alice_rq, _sq, _rt, _st, _deg, _mnt = filter_user_live_state(
        snap, username="alice", is_admin=False
    )
    assert [d["hash"] for d in alice_dl] == ["h-alice"]
    assert [r["id"] for r in alice_rq] == [1]

    admin_dl, admin_rq, *_ = filter_user_live_state(snap, username="owner", is_admin=True)
    assert {d["hash"] for d in admin_dl} == {"h-alice", "h-bob"}
    assert {r["id"] for r in admin_rq} == {1, 2}


def test_requests_live_scope_makes_zero_upstream_calls_when_collector_warm(
    as_viewer: TestClient,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    """GET /api/requests/me?scope=live serves from LiveStateCollector with zero upstream calls."""
    now = time.time()
    snap = LiveStateSnapshot(
        torrents=SourceSnapshot(
            value=(
                {
                    "hash": "abc123",
                    "name": "Arrival.2016.1080p",
                    "title": "Arrival",
                    "state": "downloading",
                    "raw_state": "downloading",
                    "progress": 64.0,
                    "download_speed": 5_000_000,
                    "download_speed_human": "5.0 MB/s",
                    "eta": "4m",
                    "eta_seconds": 240,
                },
            ),
            as_of=now,
            initialized=True,
        ),
        radarr_queue=SourceSnapshot(
            value=(
                {
                    "id": 99,
                    "downloadId": "ABC123",
                    "title": "Arrival",
                    "size": 1000,
                    "sizeleft": 360,
                    "movie": {"title": "Arrival", "year": 2016, "tmdbId": 329865, "tags": [5]},
                },
            ),
            as_of=now,
            initialized=True,
        ),
        sonarr_queue=SourceSnapshot(value=(), as_of=now, initialized=True),
        radarr_tags=SourceSnapshot(
            value=({"id": 5, "label": viewer.username},),
            as_of=now,
            initialized=True,
        ),
        sonarr_tags=SourceSnapshot(value=(), as_of=now, initialized=True),
    )

    upstream_called = False

    async def boom(*_a: Any, **_kw: Any):
        nonlocal upstream_called
        upstream_called = True
        raise AssertionError("Upstream must not be called when live_collector is warm")

    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rk")
    monkeypatch.setattr(radarr, "get_queue", boom)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit:8080")
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", boom)

    live_collector.set_snapshot_for_test(snap, warm=True)
    try:
        resp = as_viewer.get("/api/requests/me?scope=live")
        assert resp.status_code == 200
        assert upstream_called is False
        body = resp.json()
        assert body["scope"] == "live"
        assert len(body["requests"]) >= 1
        item = body["requests"][0]
        assert item["title"] == "Arrival"
        assert item["has_live_speed"] is True
        assert item["derived_state"]["code"] == "downloading"
    finally:
        live_collector.reset()


def test_pulse_endpoint_returns_deterministic_revs_badges_live_and_next_ms(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
):
    """GET /api/pulse returns deterministic rev hashes, badges, filtered live ticks, and next_ms."""
    db.add(
        SubtitleRequest(
            user_id=viewer.id,
            omnisub_id="pulse-sub-1",
            title="Dune",
            media_type="movie",
            status="completed",
        )
    )
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Arrival",
            media_type="movie",
            result="submitted",
        )
    )
    db.commit()

    # 1. Idle pulse -> next_ms = 15000, subtitles_unseen = 1
    live_collector.reset()
    resp_idle = as_viewer.get("/api/pulse")
    assert resp_idle.status_code == 200
    body_idle = resp_idle.json()
    assert set(body_idle["rev"].keys()) == {"requests", "subtitles", "attention"}
    assert all(len(v) == 8 for v in body_idle["rev"].values())
    assert body_idle["badges"]["subtitles_unseen"] == 1
    assert body_idle["live"] == []
    assert body_idle["next_ms"] == 15000

    # Deterministic on repeat poll
    resp_idle_2 = as_viewer.get("/api/pulse")
    assert resp_idle_2.json()["rev"] == body_idle["rev"]

    # 2. Active download pulse -> next_ms = 5000, live tick included, requests rev changes
    now = time.time()
    live_collector.set_snapshot_for_test(
        LiveStateSnapshot(
            torrents=SourceSnapshot(
                value=(
                    {
                        "hash": "xyz789",
                        "name": "Arrival.2016",
                        "title": "Arrival",
                        "state": "downloading",
                        "raw_state": "downloading",
                        "progress": 43.0,
                        "download_speed": 3_000_000,
                        "eta_seconds": 540,
                    },
                ),
                as_of=now,
                initialized=True,
            ),
            radarr_queue=SourceSnapshot(
                value=(
                    {
                        "id": 44,
                        "downloadId": "XYZ789",
                        "movie": {"title": "Arrival", "tags": [7]},
                    },
                ),
                as_of=now,
                initialized=True,
            ),
            sonarr_queue=SourceSnapshot(value=(), as_of=now, initialized=True),
            radarr_tags=SourceSnapshot(
                value=({"id": 7, "label": viewer.username},),
                as_of=now,
                initialized=True,
            ),
            sonarr_tags=SourceSnapshot(value=(), as_of=now, initialized=True),
        ),
        warm=True,
    )
    try:
        resp_active = as_viewer.get("/api/pulse")
        assert resp_active.status_code == 200
        body_active = resp_active.json()
        assert body_active["next_ms"] == 5000
        assert len(body_active["live"]) == 1
        tick = body_active["live"][0]
        assert tick["request_id"] == "dl-xyz789"
        assert tick["state"] == "downloading"
        assert tick["pct"] == 43.0
        assert tick["eta_s"] == 540
        assert tick["has_live_speed"] is True
        assert body_active["rev"]["requests"] != body_idle["rev"]["requests"]
    finally:
        live_collector.reset()
