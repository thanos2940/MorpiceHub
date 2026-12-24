"""Tests for slim GET /api/subtitles/me projection, read_only mode, and benchmark."""

from __future__ import annotations

import json
import time
from datetime import timedelta

from sqlmodel import select

from app import subtitles
from app.integrations.omnisub import omnisub
from app.models import SubtitleRequest, utcnow


def _make_episodes(season: int | None, count: int, *, done: int = 0, failed: int = 0) -> list[dict]:
    eps: list[dict] = []
    for i in range(1, count + 1):
        if i <= done:
            state = "completed"
            progress = 100
        elif i <= done + failed:
            state = "failed"
            progress = 0
        else:
            state = "translating"
            progress = 40
        ep: dict = {
            "season": season,
            "episode": i if season is not None else None,
            "title": f"Episode {i}" if season is not None else "Movie",
            "state": state,
            "detail": None,
            "error": "whisper_timeout" if state == "failed" else None,
            "progress": progress,
            "queue_position": 4 if season is None else None,
            "retranslate": False,
        }
        eps.append(ep)
    return eps


def _make_logs(prefix: str, count: int = 30) -> list[str]:
    return [f"[2026-01-01 12:00:{i:02d}] {prefix} log line #{i} processing subtitle segment" for i in range(count)]


def _insert_request(
    db,
    viewer,
    *,
    omnisub_id: str,
    media_type: str,
    title: str,
    year: int = 2024,
    season: int | None = None,
    batch_id: str | None = None,
    status: str = "in_progress",
    episodes: list[dict] | None = None,
    logs: list[str] | None = None,
    updated_at=None,
    seen_at=None,
) -> SubtitleRequest:
    now = utcnow()
    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id=omnisub_id,
        batch_id=batch_id,
        media_type=media_type,
        title=title,
        year=year,
        season=season,
        language="el",
        status=status,
        episodes_json=json.dumps(episodes or []),
        logs_json=json.dumps(logs or []),
        created_at=now,
        updated_at=updated_at or now,
        seen_at=seen_at,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def test_slim_projection_default_and_include_details_opt_in(as_viewer, viewer, db, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")
    # Avoid inline refresh during listing
    async def no_refresh(*_a, **_kw):
        return []
    monkeypatch.setattr(subtitles, "refresh_many", no_refresh)

    # 1. Movie with queue_position and logs
    _insert_request(
        db, viewer,
        omnisub_id="req-movie",
        media_type="movie",
        title="Arrival",
        year=2016,
        status="queued",
        episodes=_make_episodes(None, 1, done=0),
        logs=_make_logs("movie", 30),
    )
    # 2. Small single-season show (16 episodes — boundary included in slim mode)
    _insert_request(
        db, viewer,
        omnisub_id="req-small-16",
        media_type="show",
        title="Severance",
        year=2022,
        season=1,
        status="in_progress",
        episodes=_make_episodes(1, 16, done=8),
        logs=_make_logs("small16", 30),
    )
    # 3. Large single-season show (17 episodes — omitted in slim mode, season_counts populated)
    _insert_request(
        db, viewer,
        omnisub_id="req-large-17",
        media_type="show",
        title="Lost",
        year=2004,
        season=1,
        status="partial",
        episodes=_make_episodes(1, 17, done=10, failed=2),
        logs=_make_logs("large17", 30),
    )
    # 4. Whole-show batch (2 seasons, 6 episodes total — omitted in slim mode, season_counts populated)
    _insert_request(
        db, viewer,
        omnisub_id="req-whole-s1",
        media_type="show",
        title="Dark",
        year=2017,
        season=1,
        batch_id="batch-dark",
        status="completed",
        episodes=_make_episodes(1, 3, done=3),
        logs=_make_logs("dark-s1", 20),
    )
    _insert_request(
        db, viewer,
        omnisub_id="req-whole-s2",
        media_type="show",
        title="Dark",
        year=2017,
        season=2,
        batch_id="batch-dark",
        status="in_progress",
        episodes=_make_episodes(2, 3, done=1),
        logs=_make_logs("dark-s2", 20),
    )

    # Default slim mode
    slim_res = as_viewer.get("/api/subtitles/me")
    assert slim_res.status_code == 200
    by_title = {item["title"]: item for item in slim_res.json()["requests"]}

    # Movie: logs=[], episodes=[], queue_position=4, season_counts=[]
    movie = by_title["Arrival"]
    assert movie["logs"] == []
    assert movie["episodes"] == []
    assert movie["queue_position"] == 4
    assert movie["season_counts"] == []
    assert movie["total"] == 1
    assert movie["done"] == 0
    assert movie["status"] == "queued"

    # Small single-season (16 eps): logs=[], episodes kept, season_counts=[]
    small = by_title["Severance"]
    assert small["logs"] == []
    assert len(small["episodes"]) == 16
    assert small["season_counts"] == []
    assert small["queue_position"] is None
    assert small["done"] == 8 and small["total"] == 16
    assert small["stage"] == "translating"

    # Large single-season (17 eps): logs=[], episodes=[], season_counts populated, error preserved
    large = by_title["Lost"]
    assert large["logs"] == []
    assert large["episodes"] == []
    assert large["season_counts"] == [{"season": 1, "done": 10, "total": 17}]
    assert large["done"] == 10 and large["total"] == 17
    assert large["error"] == "whisper_timeout"
    assert large["summary"]["completed"] == 10
    assert large["summary"]["failed"] == 2

    # Whole-show batch: logs=[], episodes=[], season_counts sorted by season
    whole = by_title["Dark"]
    assert whole["whole_show"] is True
    assert whole["logs"] == []
    assert whole["episodes"] == []
    assert whole["season_counts"] == [
        {"season": 1, "done": 3, "total": 3},
        {"season": 2, "done": 1, "total": 3},
    ]
    assert whole["done"] == 4 and whole["total"] == 6

    # Full opt-in mode (include_details=true)
    full_res = as_viewer.get("/api/subtitles/me?include_details=true")
    assert full_res.status_code == 200
    full_by_title = {item["title"]: item for item in full_res.json()["requests"]}

    assert len(full_by_title["Arrival"]["episodes"]) == 1
    assert len(full_by_title["Arrival"]["logs"]) == 30
    assert full_by_title["Arrival"]["queue_position"] == 4

    assert len(full_by_title["Lost"]["episodes"]) == 17
    assert len(full_by_title["Lost"]["logs"]) == 30
    assert full_by_title["Lost"]["season_counts"] == [{"season": 1, "done": 10, "total": 17}]

    assert len(full_by_title["Dark"]["episodes"]) == 6
    assert len(full_by_title["Dark"]["logs"]) == 30
    assert full_by_title["Dark"]["season_counts"] == [
        {"season": 1, "done": 3, "total": 3},
        {"season": 2, "done": 1, "total": 3},
    ]


def test_read_only_mode_skips_mark_seen_refresh_and_json_parsing(as_viewer, viewer, db, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")

    # Store intentionally invalid JSON in episodes_json/logs_json to prove read_only=true never parses them.
    stale_time = utcnow() - timedelta(minutes=5)
    # One active stale request (would normally trigger inline refresh_many)
    row_active = _insert_request(
        db, viewer,
        omnisub_id="req-stale-active",
        media_type="show",
        title="Silo",
        year=2023,
        season=1,
        status="in_progress",
        episodes=_make_episodes(1, 10, done=3),
        logs=_make_logs("silo", 30),
        updated_at=stale_time,
    )
    row_active.episodes_json = "{invalid-episodes-json"
    row_active.logs_json = "{invalid-logs-json"
    db.add(row_active)
    # One completed unseen request (would normally be marked seen by mark_seen)
    row_done = _insert_request(
        db, viewer,
        omnisub_id="req-done-unseen",
        media_type="movie",
        title="Dune",
        year=2021,
        status="completed",
        episodes=_make_episodes(None, 1, done=1),
        logs=_make_logs("dune", 30),
        seen_at=None,
    )
    row_done.episodes_json = "{invalid-episodes-json"
    row_done.logs_json = "{invalid-logs-json"
    db.add(row_done)
    db.commit()

    refresh_calls = 0
    mark_seen_calls = 0
    public_group_calls = 0

    async def spy_refresh_many(*args, **kwargs):
        nonlocal refresh_calls
        refresh_calls += 1
        return []

    def spy_mark_seen(*args, **kwargs):
        nonlocal mark_seen_calls
        mark_seen_calls += 1

    orig_public_group = subtitles.public_group

    def spy_public_group(*args, **kwargs):
        nonlocal public_group_calls
        public_group_calls += 1
        return orig_public_group(*args, **kwargs)

    monkeypatch.setattr(subtitles, "refresh_many", spy_refresh_many)
    monkeypatch.setattr(subtitles, "mark_seen", spy_mark_seen)
    monkeypatch.setattr(subtitles, "public_group", spy_public_group)

    res = as_viewer.get("/api/subtitles/me?read_only=true")
    assert res.status_code == 200
    body = res.json()

    assert refresh_calls == 0, "read_only=true must not call subtitles.refresh_many"
    assert mark_seen_calls == 0, "read_only=true must not call subtitles.mark_seen"
    assert public_group_calls == 0, "read_only=true must use public_group_shallow without parsing JSON"

    # Unseen badge must remain intact
    unseen = as_viewer.get("/api/subtitles/unseen").json()
    assert unseen == {"unseen": 1}

    expected_keys = {
        "id",
        "batch_id",
        "media_type",
        "title",
        "year",
        "season",
        "seasons",
        "whole_show",
        "status",
        "unseen",
    }
    assert len(body["requests"]) == 2
    for item in body["requests"]:
        assert set(item.keys()) == expected_keys

    by_title = {item["title"]: item for item in body["requests"]}
    assert by_title["Dune"]["unseen"] is True
    assert by_title["Dune"]["status"] == "completed"
    assert by_title["Silo"]["unseen"] is False
    assert by_title["Silo"]["season"] == 1
    assert by_title["Silo"]["seasons"] == [1]


def test_benchmark_slim_vs_full_60_requests(as_viewer, viewer, db, monkeypatch):
    """Benchmark slim mode vs include_details=true on 60 populated requests."""
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")

    async def no_refresh(*_a, **_kw):
        return []

    monkeypatch.setattr(subtitles, "refresh_many", no_refresh)

    now = utcnow()
    rows: list[SubtitleRequest] = []
    # 20 whole-show batches x 3 seasons = 60 SubtitleRequest rows (each with 20 episodes + 30 logs)
    for show_idx in range(20):
        batch_id = f"bench-batch-{show_idx}"
        for season_num in (1, 2, 3):
            rows.append(
                SubtitleRequest(
                    user_id=viewer.id,
                    omnisub_id=f"bench-{show_idx}-s{season_num}",
                    batch_id=batch_id,
                    media_type="show",
                    title=f"Benchmark Show {show_idx}",
                    year=2020 + (show_idx % 5),
                    season=season_num,
                    language="el",
                    status="completed",
                    episodes_json=json.dumps(_make_episodes(season_num, 20, done=18, failed=2)),
                    logs_json=json.dumps(_make_logs(f"show-{show_idx}-s{season_num}", 30)),
                    created_at=now,
                    updated_at=now,
                    seen_at=now,
                )
            )
    db.add_all(rows)
    db.commit()

    # Measure HTTP payload sizes
    full_resp = as_viewer.get("/api/subtitles/me?include_details=true")
    slim_resp = as_viewer.get("/api/subtitles/me")
    readonly_resp = as_viewer.get("/api/subtitles/me?read_only=true")
    assert full_resp.status_code == 200
    assert slim_resp.status_code == 200
    assert readonly_resp.status_code == 200

    full_bytes = len(full_resp.content)
    slim_bytes = len(slim_resp.content)
    readonly_bytes = len(readonly_resp.content)

    assert slim_bytes < full_bytes * 0.25, (
        f"Expected slim payload ({slim_bytes} B) to be <25% of full payload ({full_bytes} B)"
    )
    assert readonly_bytes < slim_bytes, (
        f"Expected read_only payload ({readonly_bytes} B) to be smaller than slim ({slim_bytes} B)"
    )

    # Measure serialization time across 10 iterations on the 60 rows
    loaded = list(db.exec(select(SubtitleRequest).where(SubtitleRequest.user_id == viewer.id)).all())
    groups = subtitles.group_rows(loaded)

    t0 = time.perf_counter()
    for _ in range(10):
        json.dumps([subtitles.public_group(g, False, include_details=True) for g in groups])
    full_ms = (time.perf_counter() - t0) * 1000 / 10

    t1 = time.perf_counter()
    for _ in range(10):
        json.dumps([subtitles.public_group(g, False, include_details=False) for g in groups])
    slim_ms = (time.perf_counter() - t1) * 1000 / 10

    t2 = time.perf_counter()
    for _ in range(10):
        json.dumps([subtitles.public_group_shallow(g) for g in groups])
    readonly_ms = (time.perf_counter() - t2) * 1000 / 10

    assert slim_ms < full_ms, f"Expected slim ({slim_ms:.2f}ms) faster than full ({full_ms:.2f}ms)"
    assert readonly_ms < slim_ms, f"Expected read_only ({readonly_ms:.2f}ms) faster than slim ({slim_ms:.2f}ms)"
    print(
        f"\n[Benchmark 60 rows / 20 multi-season shows] "
        f"bytes: full={full_bytes:,}B, slim={slim_bytes:,}B ({100 - slim_bytes / full_bytes * 100:.1f}% reduction), "
        f"read_only={readonly_bytes:,}B ({100 - readonly_bytes / full_bytes * 100:.1f}% reduction) | "
        f"serialize: full={full_ms:.2f}ms, slim={slim_ms:.2f}ms, read_only={readonly_ms:.2f}ms"
    )
