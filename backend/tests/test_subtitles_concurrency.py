"""Regression and benchmark tests for bounded concurrency, batch commits,
and Plex allLeaves TTL caching in subtitle orchestration.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from datetime import timedelta

import pytest
from sqlmodel import Session, select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app import subtitles
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.models import SubtitleRequest, utcnow

SHOW_ITEM = {
    "key": "show:371980",
    "media_type": "show",
    "title": "Severance",
    "year": 2022,
    "tmdb_id": 95396,
    "tvdb_id": 371980,
    "has_file": True,
    "poster": "https://img/severance.jpg",
}


def _ep(season: int, episode: int, state: str = "queued") -> dict:
    return {
        "episode_name": f"S{season:02d}E{episode:02d}",
        "season": season,
        "episode": episode,
        "title": f"Ep {episode}",
        "state": state,
    }


def _count_commits(monkeypatch) -> list[int]:
    """Instrument Session.commit to count commits across the test."""
    orig_commit = Session.commit
    counter = [0]

    def tracked_commit(self, *args, **kwargs):
        counter[0] += 1
        return orig_commit(self, *args, **kwargs)

    monkeypatch.setattr(Session, "commit", tracked_commit)
    return counter


# --------------------------------------------------------------------------
# 1. refresh_many & poll_once concurrency, single commit, and benchmark
# --------------------------------------------------------------------------


async def test_poll_once_fetches_concurrently_and_commits_once(viewer, db, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    num_rows = 10
    delay = 0.04
    for i in range(num_rows):
        db.add(
            SubtitleRequest(
                user_id=viewer.id,
                omnisub_id=f"od-poll-{i}",
                media_type="show",
                title="Severance",
                year=2022,
                tvdb_id=371980,
                season=i + 1,
                status="translating",
                episodes_json=json.dumps([_ep(i + 1, 1, "translating")]),
            )
        )
    db.commit()

    in_flight = 0
    peak_in_flight = 0

    async def slow_get(omnisub_id: str) -> dict:
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            idx = int(omnisub_id.rsplit("-", 1)[1])
            return {
                "id": omnisub_id,
                "status": "translating",
                "episodes": [_ep(idx + 1, 1, "translating")],
            }
        finally:
            in_flight -= 1

    monkeypatch.setattr(omnisub, "get_request", slow_get)
    commits = _count_commits(monkeypatch)

    t0 = time.monotonic()
    checked = await subtitles.poll_once()
    elapsed = time.monotonic() - t0

    assert checked == num_rows
    assert peak_in_flight >= 2, "Omnisub get_request calls must run concurrently"
    assert peak_in_flight <= subtitles._OMNISUB_READ_CONCURRENCY
    assert commits[0] == 1, f"Expected 1 batch commit, got {commits[0]}"
    # Sequential baseline would be 10 * 0.04 = 0.40s; concurrency=5 should be ~0.08s.
    assert elapsed < num_rows * delay * 0.65, f"Expected parallel speedup, took {elapsed:.3f}s"


async def test_refresh_many_handles_mixed_success_404_and_transient_error_in_one_commit(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    r_ok = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-ok", media_type="movie", title="Arrival",
        tmdb_id=329865, status="translating",
        episodes_json=json.dumps([{"episode_name": "Arrival", "state": "translating"}]),
    )
    r_404 = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-404", media_type="movie", title="Dune",
        tmdb_id=438631, status="queued",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "queued"}]),
    )
    r_err = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-err", media_type="movie", title="Tenet",
        tmdb_id=577922, status="queued",
        episodes_json=json.dumps([{"episode_name": "Tenet", "state": "queued"}]),
    )
    db.add_all([r_ok, r_404, r_err])
    db.commit()

    from app import push

    notified = []

    async def fake_notify(user_id, kind, title, scope, request_id, *, done=0, total=0):
        notified.append((title, kind))

    monkeypatch.setattr(push, "notify_subtitles", fake_notify)
    monkeypatch.setattr(push, "locale_of", lambda _: "en")

    async def get_req(omnisub_id: str) -> dict:
        if omnisub_id == "od-404":
            raise OmnisubError("http_404", "Unknown request", status_code=404)
        if omnisub_id == "od-err":
            raise OmnisubError("unreachable", "Temporary outage", status_code=503)
        return {
            "id": "od-ok",
            "status": "translating",
            "episodes": [{"episode_name": "Arrival", "state": "translating"}],
        }

    monkeypatch.setattr(omnisub, "get_request", get_req)
    commits = _count_commits(monkeypatch)

    await subtitles.refresh_many(db, [r_ok, r_404, r_err])

    assert r_ok.status == "translating"
    assert r_404.status == "failed"
    assert r_err.status == "queued"
    assert notified == [("Dune", "failed")]
    # 1 commit for refresh_many batch + 1 commit inside _notify for r_404.
    assert commits[0] == 2


# --------------------------------------------------------------------------
# 2. REST endpoints: GET /api/subtitles/me and GET /api/subtitles/{id}
# --------------------------------------------------------------------------


def test_get_my_subtitles_refreshes_stale_rows_concurrently(as_viewer, viewer, db, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    stale_time = utcnow() - timedelta(seconds=60)
    delay = 0.04
    for i in range(4):
        db.add(
            SubtitleRequest(
                user_id=viewer.id,
                omnisub_id=f"od-me-{i}",
                media_type="show",
                title="Severance",
                year=2022,
                tvdb_id=371980,
                season=i + 1,
                status="translating",
                updated_at=stale_time,
                episodes_json=json.dumps([_ep(i + 1, 1, "translating")]),
            )
        )
    db.commit()

    in_flight = 0
    peak_in_flight = 0

    async def slow_get(omnisub_id: str) -> dict:
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {"id": omnisub_id, "status": "translating", "episodes": [_ep(1, 1, "translating")]}
        finally:
            in_flight -= 1

    monkeypatch.setattr(omnisub, "get_request", slow_get)
    commits = _count_commits(monkeypatch)

    t0 = time.monotonic()
    res = as_viewer.get("/api/subtitles/me")
    elapsed = time.monotonic() - t0

    assert res.status_code == 200
    assert peak_in_flight >= 2
    assert peak_in_flight <= subtitles._OMNISUB_READ_CONCURRENCY
    # 1 commit for refresh_many + 1 commit for mark_seen (vs 5 if per-row commit).
    assert commits[0] == 2
    assert elapsed < 4 * delay * 0.85


def test_get_subtitle_request_refreshes_batch_concurrently_in_one_commit(
    as_viewer, viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    delay = 0.04
    rows = []
    for i in range(6):
        row = SubtitleRequest(
            user_id=viewer.id,
            omnisub_id=f"od-detail-{i}",
            media_type="show",
            title="Severance",
            year=2022,
            tvdb_id=371980,
            season=i + 1,
            batch_id="batch-detail",
            status="translating",
            episodes_json=json.dumps([_ep(i + 1, 1, "translating")]),
        )
        db.add(row)
        rows.append(row)
    db.commit()
    db.refresh(rows[0])

    in_flight = 0
    peak_in_flight = 0

    async def slow_get(omnisub_id: str) -> dict:
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            idx = int(omnisub_id.rsplit("-", 1)[1])
            return {
                "id": omnisub_id,
                "status": "translating",
                "episodes": [_ep(idx + 1, 1, "translating")],
            }
        finally:
            in_flight -= 1

    monkeypatch.setattr(omnisub, "get_request", slow_get)
    commits = _count_commits(monkeypatch)

    t0 = time.monotonic()
    res = as_viewer.get(f"/api/subtitles/{rows[0].id}")
    elapsed = time.monotonic() - t0

    assert res.status_code == 200
    assert peak_in_flight >= 2
    assert peak_in_flight <= subtitles._OMNISUB_READ_CONCURRENCY
    assert commits[0] == 1
    assert elapsed < 6 * delay * 0.75


# --------------------------------------------------------------------------
# 3. Plex allLeaves TTL cache + _refresh_plex bounded parallelism & dedup
# --------------------------------------------------------------------------


async def test_plex_episode_keys_caches_all_leaves_and_refreshes_concurrently(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "test-token")

    all_leaves_calls = 0
    leaves = [
        {"parentIndex": s, "index": e, "ratingKey": f"ep-{s}-{e}"}
        for s in range(1, 4)
        for e in range(1, 5)
    ]

    async def fake_plex_get(path: str, **_kwargs):
        nonlocal all_leaves_calls
        if path == "/library/metadata/show-rk/allLeaves":
            all_leaves_calls += 1
            await asyncio.sleep(0.02)
            return {"MediaContainer": {"Metadata": leaves}}
        raise AssertionError(f"Unexpected Plex GET: {path}")

    delay = 0.04
    in_flight = 0
    peak_in_flight = 0
    refreshed: list[str] = []

    async def slow_refresh_item(rating_key: str) -> None:
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            refreshed.append(rating_key)
        finally:
            in_flight -= 1

    monkeypatch.setattr(plex, "get", fake_plex_get)
    monkeypatch.setattr(plex, "refresh_item", slow_refresh_item)

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-plex",
        media_type="show",
        title="Severance",
        year=2022,
        tvdb_id=371980,
        season=1,
        status="in_progress",
        plex_rating_key="show-rk",
        episodes_json="[]",
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    # 10 unique episodes across 3 seasons + 2 duplicate entries.
    episodes = [
        _ep(1, 1, "completed"),
        _ep(1, 2, "completed"),
        _ep(1, 3, "completed"),
        _ep(1, 4, "completed"),
        _ep(2, 1, "completed"),
        _ep(2, 2, "completed"),
        _ep(2, 3, "completed"),
        _ep(3, 1, "completed"),
        _ep(3, 2, "completed"),
        _ep(3, 3, "completed"),
        _ep(1, 1, "completed"),  # duplicate
        _ep(2, 2, "completed"),  # duplicate
    ]

    t0 = time.monotonic()
    await subtitles._refresh_plex(db, row, episodes)
    elapsed = time.monotonic() - t0

    assert all_leaves_calls == 1, f"Expected 1 allLeaves fetch, got {all_leaves_calls}"
    assert len(refreshed) == 10
    assert len(set(refreshed)) == 10
    assert peak_in_flight >= 2
    assert peak_in_flight <= subtitles._PLEX_REFRESH_CONCURRENCY
    assert elapsed < 10 * delay * 0.65, f"Expected parallel Plex refresh speedup, took {elapsed:.3f}s"

    # Second call within TTL_METADATA must reuse cached allLeaves without another HTTP GET.
    more = await plex.episode_keys("show-rk", 3, [4])
    assert more == ["ep-3-4"]
    assert all_leaves_calls == 1


# --------------------------------------------------------------------------
# 4. submit_show concurrency, single commit, and partial failure persistence
# --------------------------------------------------------------------------


async def test_submit_show_runs_setup_lookups_and_chunks_concurrently_in_one_commit(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "test-token")

    delay = 0.04
    setup_in_flight = 0
    setup_peak = 0
    lookup_in_flight = 0
    lookup_peak = 0
    submit_in_flight = 0
    submit_peak = 0
    submitted_counter = 0

    async def slow_lookup(query: dict) -> dict:
        nonlocal setup_in_flight, setup_peak, lookup_in_flight, lookup_peak
        if query.get("season") is None:
            setup_in_flight += 1
            setup_peak = max(setup_peak, setup_in_flight)
            try:
                await asyncio.sleep(delay)
                return {
                    "title": "Severance",
                    "year": 2022,
                    "language": "el",
                    "episodes": [],
                    "seasons": [
                        {"season": s, "episodes": 6, "downloaded": 6, "with_subtitle": 0}
                        for s in range(1, 5)
                    ],
                }
            finally:
                setup_in_flight -= 1
        lookup_in_flight += 1
        lookup_peak = max(lookup_peak, lookup_in_flight)
        try:
            await asyncio.sleep(delay)
            s = query["season"]
            return {
                "title": "Severance",
                "year": 2022,
                "language": "el",
                "episodes": [_ep(s, e, "requestable") for e in range(1, 7)],
            }
        finally:
            lookup_in_flight -= 1

    async def slow_caps() -> dict:
        nonlocal setup_in_flight, setup_peak
        setup_in_flight += 1
        setup_peak = max(setup_peak, setup_in_flight)
        try:
            await asyncio.sleep(delay)
            return {"max_episodes": 3}
        finally:
            setup_in_flight -= 1

    async def slow_plex_search(query: str, limit: int = 8) -> list[dict]:
        nonlocal setup_in_flight, setup_peak
        setup_in_flight += 1
        setup_peak = max(setup_peak, setup_in_flight)
        try:
            await asyncio.sleep(delay)
            return [{"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "show-rk"}]
        finally:
            setup_in_flight -= 1

    async def slow_submit(query: dict) -> dict:
        nonlocal submit_in_flight, submit_peak, submitted_counter
        submit_in_flight += 1
        submit_peak = max(submit_peak, submit_in_flight)
        try:
            await asyncio.sleep(delay)
            submitted_counter += 1
            s = query["season"]
            eps = query.get("episodes") or []
            return {
                "id": f"od-s{s}-{submitted_counter}",
                "status": "in_progress",
                "title": "Severance",
                "year": 2022,
                "language": "el",
                "episodes": [_ep(s, e, "queued") for e in eps],
            }
        finally:
            submit_in_flight -= 1

    monkeypatch.setattr(omnisub, "lookup", slow_lookup)
    monkeypatch.setattr(omnisub, "capabilities", slow_caps)
    monkeypatch.setattr(plex, "search", slow_plex_search)
    monkeypatch.setattr(omnisub, "request_subtitles", slow_submit)
    commits = _count_commits(monkeypatch)

    t0 = time.monotonic()
    rows, responses = await subtitles.submit_show(db, viewer, SHOW_ITEM)
    elapsed = time.monotonic() - t0

    assert len(rows) == 8
    assert all(r is not None for r in responses)
    assert len({r.batch_id for r in rows}) == 1
    assert all(r.plex_rating_key == "show-rk" for r in rows)
    assert [r.season for r in rows] == [1, 1, 2, 2, 3, 3, 4, 4]
    assert setup_peak >= 2, "show_plan, max_episodes, and _plex_key must run concurrently"
    assert lookup_peak >= 2, "Large-season lookups must run concurrently"
    assert lookup_peak <= subtitles._OMNISUB_READ_CONCURRENCY
    assert submit_peak >= 2, "Chunk submissions must run concurrently"
    assert submit_peak <= subtitles._OMNISUB_SUBMIT_CONCURRENCY
    assert commits[0] == 1, f"Expected 1 commit for all created rows, got {commits[0]}"
    # Sequential baseline: (3 setup + 4 lookups + 8 submits) * 0.04 = 0.60s.
    # Parallel: 1*0.04 + 1*0.04 + 2*0.04 = ~0.16s.
    assert elapsed < 15 * delay * 0.65, f"Expected parallel submit_show speedup, took {elapsed:.3f}s"


async def test_submit_show_persists_accepted_chunks_on_partial_failure(viewer, db, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    async def fake_lookup(query: dict) -> dict:
        return {
            "title": "Severance",
            "year": 2022,
            "language": "el",
            "episodes": [],
            "seasons": [
                {"season": s, "episodes": 4, "downloaded": 4, "with_subtitle": 0}
                for s in range(1, 5)
            ],
        }

    async def fake_caps() -> dict:
        return {"max_episodes": 30}

    async def failing_submit(query: dict) -> dict:
        await asyncio.sleep(0.01)
        if query["season"] == 3:
            raise OmnisubError("unreachable", "Season 3 timed out", status_code=503)
        return {
            "id": f"od-s{query['season']}",
            "status": "in_progress",
            "title": "Severance",
            "year": 2022,
            "language": "el",
            "episodes": [_ep(query["season"], 1, "queued")],
        }

    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(omnisub, "capabilities", fake_caps)
    monkeypatch.setattr(omnisub, "request_subtitles", failing_submit)
    commits = _count_commits(monkeypatch)

    with pytest.raises(OmnisubError) as exc:
        await subtitles.submit_show(db, viewer, SHOW_ITEM)
    assert exc.value.code == "unreachable"

    persisted = db.exec(select(SubtitleRequest)).all()
    assert sorted(r.season for r in persisted) == [1, 2, 4]
    assert len({r.batch_id for r in persisted}) == 1
    assert commits[0] == 1


# --------------------------------------------------------------------------
# 5. cancel_request concurrency, 404 ignore semantics, and single commit
# --------------------------------------------------------------------------


async def test_cancel_request_runs_concurrently_ignores_404_and_commits_once(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")

    rows = []
    for i in range(6):
        row = SubtitleRequest(
            user_id=viewer.id,
            omnisub_id=f"od-cancel-{i}",
            media_type="show",
            title="Severance",
            year=2022,
            tvdb_id=371980,
            season=i + 1,
            batch_id="batch-cancel",
            status="translating",
            episodes_json=json.dumps([_ep(i + 1, 1, "translating")]),
        )
        db.add(row)
        rows.append(row)
    db.commit()
    db.refresh(rows[0])

    delay = 0.04
    in_flight = 0
    peak_in_flight = 0
    cancelled_ids: list[str] = []

    async def slow_cancel(omnisub_id: str) -> dict:
        nonlocal in_flight, peak_in_flight
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            cancelled_ids.append(omnisub_id)
            if omnisub_id == "od-cancel-2":
                raise OmnisubError("http_404", "Already gone", status_code=404)
            return {"id": omnisub_id, "status": "cancelled"}
        finally:
            in_flight -= 1

    monkeypatch.setattr(omnisub, "cancel_request", slow_cancel)
    commits = _count_commits(monkeypatch)

    t0 = time.monotonic()
    result_rows = await subtitles.cancel_request(db, rows[0])
    elapsed = time.monotonic() - t0

    assert len(result_rows) == 6
    assert all(r.status == "cancelled" for r in result_rows)
    assert set(cancelled_ids) == {f"od-cancel-{i}" for i in range(6)}
    assert peak_in_flight >= 2
    assert peak_in_flight <= subtitles._OMNISUB_READ_CONCURRENCY
    assert commits[0] == 1
    assert elapsed < 6 * delay * 0.75


async def test_cancel_request_commits_succeeded_seasons_on_partial_failure(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")

    rows = []
    for i in range(3):
        row = SubtitleRequest(
            user_id=viewer.id,
            omnisub_id=f"od-cfail-{i}",
            media_type="show",
            title="Severance",
            year=2022,
            tvdb_id=371980,
            season=i + 1,
            batch_id="batch-cfail",
            status="queued",
            episodes_json=json.dumps([_ep(i + 1, 1, "queued")]),
        )
        db.add(row)
        rows.append(row)
    db.commit()
    db.refresh(rows[0])

    async def failing_cancel(omnisub_id: str) -> dict:
        if omnisub_id == "od-cfail-1":
            raise OmnisubError("unreachable", "Omnisub down", status_code=503)
        return {"id": omnisub_id, "status": "cancelled"}

    monkeypatch.setattr(omnisub, "cancel_request", failing_cancel)
    commits = _count_commits(monkeypatch)

    outcome = await subtitles.cancel_request(db, rows[0], with_outcome=True)
    assert outcome.partial is True
    assert outcome.cancelled_count == 2
    assert outcome.failed_count == 1
    assert outcome.cancelled_seasons == [1, 3]
    assert outcome.failed_seasons == [2]
    assert "omnisub" in outcome.degraded
    assert commits[0] == 1

    for idx, r in enumerate(rows):
        db.refresh(r)
        if idx == 1:
            assert r.status == "queued"
        else:
            assert r.status == "cancelled"


async def test_cancel_request_propagates_non_404_error_without_committing_when_all_fail(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")

    rows = []
    for i in range(3):
        row = SubtitleRequest(
            user_id=viewer.id,
            omnisub_id=f"od-callfail-{i}",
            media_type="show",
            title="Severance",
            year=2022,
            tvdb_id=371980,
            season=i + 1,
            batch_id="batch-callfail",
            status="queued",
            episodes_json=json.dumps([_ep(i + 1, 1, "queued")]),
        )
        db.add(row)
        rows.append(row)
    db.commit()
    db.refresh(rows[0])

    async def all_failing_cancel(omnisub_id: str) -> dict:
        raise OmnisubError("unreachable", "Omnisub down", status_code=503)

    monkeypatch.setattr(omnisub, "cancel_request", all_failing_cancel)
    commits = _count_commits(monkeypatch)

    with pytest.raises(OmnisubError) as exc:
        await subtitles.cancel_request(db, rows[0])
    assert exc.value.code == "unreachable"
    assert commits[0] == 0
    for r in rows:
        db.refresh(r)
        assert r.status == "queued"
