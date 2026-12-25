"""Tests for subtitle inline refresh health metadata and partial-commit batch cancel."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import subtitles
from app.integrations.base import (
    CircuitBreakerOpenError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubError,
    OmnisubMaintenanceError,
    omnisub,
)
from app.models import SubtitleRequest, User, utcnow


def _ep(season: int, episode: int, state: str = "translating") -> dict:
    return {
        "season": season,
        "episode": episode,
        "episode_name": f"S{season:02d}E{episode:02d}",
        "state": state,
    }


def _stale_row(
    viewer: User,
    omnisub_id: str,
    *,
    title: str = "Severance",
    season: int | None = 1,
    batch_id: str | None = None,
    status: str = "translating",
) -> SubtitleRequest:
    old = utcnow() - timedelta(minutes=5)
    return SubtitleRequest(
        user_id=viewer.id or 1,
        omnisub_id=omnisub_id,
        media_type="show",
        title=title,
        year=2022,
        tvdb_id=371980,
        season=season,
        batch_id=batch_id,
        status=status,
        episodes_json=json.dumps([_ep(season or 1, 1, status)]),
        created_at=old,
        updated_at=old,
    )


# --------------------------------------------------------------------------
# 1. Refresh health metadata on refresh_many_with_status, /me, and /{id}
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_refresh_many_with_status_skips_in_maintenance_and_returns_metadata(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    row = _stale_row(viewer, "od-maint-1")
    db.add(row)
    db.commit()
    db.refresh(row)

    calls = 0

    async def fail_if_called(_oid: str) -> dict:
        nonlocal calls
        calls += 1
        return {}

    monkeypatch.setattr(omnisub, "get_request", fail_if_called)
    set_service_maintenance("omnisub", True)
    try:
        res = await subtitles.refresh_many_with_status(db, [row])
    finally:
        set_service_maintenance("omnisub", False)

    assert calls == 0
    assert len(res.rows) == 1
    assert res.rows[0].id == row.id
    assert res.maintenance == ["omnisub"]
    assert res.degraded == {}
    assert res.retry_after is None
    assert subtitles._last_refresh_degraded is False


@pytest.mark.asyncio
async def test_refresh_many_with_status_skips_open_breaker_with_retry_after(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    row = _stale_row(viewer, "od-breaker-1")
    db.add(row)
    db.commit()
    db.refresh(row)

    calls = 0

    async def fail_if_called(_oid: str) -> dict:
        nonlocal calls
        calls += 1
        return {}

    monkeypatch.setattr(omnisub, "get_request", fail_if_called)
    for _ in range(omnisub.breaker.threshold):
        omnisub.breaker.record_failure()
    assert omnisub.breaker.is_open is True

    res = await subtitles.refresh_many_with_status(db, [row])

    assert calls == 0
    assert len(res.rows) == 1
    assert res.maintenance == []
    assert "omnisub" in res.degraded
    assert isinstance(res.retry_after, int) and res.retry_after >= 0
    assert subtitles._last_refresh_degraded is True


@pytest.mark.asyncio
async def test_refresh_many_with_status_aborts_remaining_on_inflight_maintenance(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    rows = [_stale_row(viewer, f"od-abort-{i}", season=i + 1) for i in range(8)]
    db.add_all(rows)
    db.commit()
    for r in rows:
        db.refresh(r)

    called: list[str] = []

    async def fake_get_request(oid: str) -> dict:
        called.append(oid)
        if oid == "od-abort-0":
            raise OmnisubMaintenanceError()
        await asyncio.sleep(0.05)
        return {"id": oid, "status": "translating", "episodes": []}

    monkeypatch.setattr(omnisub, "get_request", fake_get_request)
    res = await subtitles.refresh_many_with_status(db, rows)

    assert res.maintenance == ["omnisub"]
    assert res.degraded == {}
    assert len(res.rows) == 8
    # Concurrency is 5; once item 0 raises maintenance, later queued items are skipped.
    assert len(called) <= subtitles._OMNISUB_READ_CONCURRENCY


def test_get_me_and_detail_return_maintenance_degraded_and_retry_after_with_cached_rows(
    as_viewer: TestClient, viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    row = _stale_row(viewer, "od-route-1", title="Andor")
    db.add(row)
    db.commit()
    db.refresh(row)

    # 1. OmnisubError during inline refresh -> cached row + degraded metadata
    async def err_get_request(_oid: str) -> dict:
        raise OmnisubError("unreachable", "Connection refused", status_code=503)

    monkeypatch.setattr(omnisub, "get_request", err_get_request)
    me_err = as_viewer.get("/api/subtitles/me")
    assert me_err.status_code == 200
    me_err_data = me_err.json()
    assert me_err_data["configured"] is True
    assert len(me_err_data["requests"]) == 1
    assert me_err_data["requests"][0]["title"] == "Andor"
    assert "omnisub" in me_err_data["degraded"]
    assert me_err_data["maintenance"] == []

    detail_err = as_viewer.get(f"/api/subtitles/{row.id}")
    assert detail_err.status_code == 200
    detail_err_data = detail_err.json()
    assert detail_err_data["request"]["title"] == "Andor"
    assert "omnisub" in detail_err_data["degraded"]
    assert detail_err_data["maintenance"] == []

    # 2. Maintenance mode -> cached row + maintenance metadata
    set_service_maintenance("omnisub", True)
    try:
        me_maint = as_viewer.get("/api/subtitles/me").json()
        assert len(me_maint["requests"]) == 1
        assert me_maint["maintenance"] == ["omnisub"]
        assert me_maint["degraded"] == {}
        assert "retry_after" not in me_maint

        detail_maint = as_viewer.get(f"/api/subtitles/{row.id}").json()
        assert detail_maint["request"]["title"] == "Andor"
        assert detail_maint["maintenance"] == ["omnisub"]
        assert detail_maint["degraded"] == {}
    finally:
        set_service_maintenance("omnisub", False)

    # 3. Open circuit breaker -> cached row + degraded + retry_after
    for _ in range(omnisub.breaker.threshold):
        omnisub.breaker.record_failure()
    try:
        me_cb = as_viewer.get("/api/subtitles/me").json()
        assert len(me_cb["requests"]) == 1
        assert "omnisub" in me_cb["degraded"]
        assert me_cb["maintenance"] == []
        assert isinstance(me_cb.get("retry_after"), int)

        detail_cb = as_viewer.get(f"/api/subtitles/{row.id}").json()
        assert "omnisub" in detail_cb["degraded"]
        assert detail_cb["maintenance"] == []
        assert isinstance(detail_cb.get("retry_after"), int)
    finally:
        omnisub.breaker.reset()

    # 4. Recovery -> clears degraded, maintenance, and retry_after
    async def ok_get_request(oid: str) -> dict:
        return {"id": oid, "status": "translating", "episodes": [_ep(1, 1, "translating")]}

    monkeypatch.setattr(omnisub, "get_request", ok_get_request)
    me_ok = as_viewer.get("/api/subtitles/me").json()
    assert me_ok["degraded"] == {}
    assert me_ok["maintenance"] == []
    assert "retry_after" not in me_ok


# --------------------------------------------------------------------------
# 2. Multi-season batch cancel: full, partial commit, abort, and all-fail 503
# --------------------------------------------------------------------------


def test_post_cancel_partial_failure_commits_succeeded_and_404_seasons(
    as_viewer: TestClient, viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    viewer.locale = "en"
    db.add(viewer)

    rows = [
        _stale_row(viewer, f"od-pcan-{s}", season=s, batch_id="batch-pcan", status="translating")
        for s in (1, 2, 3)
    ]
    db.add_all(rows)
    db.commit()
    for r in rows:
        db.refresh(r)

    async def partial_cancel(oid: str) -> dict:
        if oid == "od-pcan-1":
            return {"id": oid, "status": "cancelled"}
        if oid == "od-pcan-2":
            raise OmnisubError("http_404", "Already gone", status_code=404)
        raise OmnisubError("unreachable", "Timeout", status_code=503)

    monkeypatch.setattr(omnisub, "cancel_request", partial_cancel)

    res = as_viewer.post(f"/api/subtitles/{rows[0].id}/cancel")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["partial"] is True
    assert body["cancelled_count"] == 2
    assert body["failed_count"] == 1
    assert body["cancelled_seasons"] == [1, 2]
    assert body["failed_seasons"] == [3]
    assert "omnisub" in body["degraded"]
    assert body["maintenance"] == []
    assert "S3" in body["message"]

    # Local DB persisted cancelled for S1 & S2, left S3 active.
    db.expire_all()
    refreshed = [db.get(SubtitleRequest, r.id) for r in rows]
    assert refreshed[0].status == "cancelled"
    assert refreshed[1].status == "cancelled"
    assert refreshed[2].status == "translating"


def test_post_cancel_all_fail_breaker_returns_503_with_retry_after_and_no_db_changes(
    as_viewer: TestClient, viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    rows = [
        _stale_row(viewer, f"od-cbfail-{s}", season=s, batch_id="batch-cbfail", status="queued")
        for s in (1, 2)
    ]
    db.add_all(rows)
    db.commit()
    for r in rows:
        db.refresh(r)

    async def breaker_cancel(_oid: str) -> dict:
        raise OmnisubCircuitBreakerOpenError(19)

    monkeypatch.setattr(omnisub, "cancel_request", breaker_cancel)

    res = as_viewer.post(f"/api/subtitles/{rows[0].id}/cancel")
    assert res.status_code == 503
    assert res.headers.get("retry-after") == "19"
    assert res.json()["detail"]["code"] == "unreachable"

    db.expire_all()
    for r in rows:
        assert db.get(SubtitleRequest, r.id).status == "queued"


def test_post_cancel_all_fail_maintenance_returns_503_and_no_db_changes(
    as_viewer: TestClient, viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    rows = [
        _stale_row(viewer, f"od-mfail-{s}", season=s, batch_id="batch-mfail", status="queued")
        for s in (1, 2)
    ]
    db.add_all(rows)
    db.commit()
    for r in rows:
        db.refresh(r)

    calls = 0

    async def fail_if_called(_oid: str) -> dict:
        nonlocal calls
        calls += 1
        return {}

    monkeypatch.setattr(omnisub, "cancel_request", fail_if_called)
    set_service_maintenance("omnisub", True)
    try:
        res = as_viewer.post(f"/api/subtitles/{rows[0].id}/cancel")
    finally:
        set_service_maintenance("omnisub", False)

    assert calls == 0
    assert res.status_code == 503
    assert res.json()["detail"]["code"] == "maintenance"

    db.expire_all()
    for r in rows:
        assert db.get(SubtitleRequest, r.id).status == "queued"


# --------------------------------------------------------------------------
# 3. Consolidated router error handling: warning logs & bare fallback errors
# --------------------------------------------------------------------------


def test_omnisub_error_warning_logging_differs_between_lookup_and_mutations(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")

    async def fail_lookup(*_args, **_kwargs):
        raise OmnisubError("upstream_boom", "lookup exploded", status_code=500)

    async def fail_submit(*_args, **_kwargs):
        raise OmnisubError("upstream_boom", "request exploded", status_code=500)

    async def fail_cancel(*_args, **_kwargs):
        raise OmnisubError("upstream_boom", "cancel exploded", status_code=500)

    monkeypatch.setattr(subtitles, "lookup", fail_lookup)
    monkeypatch.setattr(subtitles, "submit", fail_submit)
    monkeypatch.setattr(subtitles, "cancel_request", fail_cancel)

    payload = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    }
    row = _stale_row(viewer, "od-warn-1", season=None, status="queued")
    row.media_type = "movie"
    row.tmdb_id = 329865
    row.tvdb_id = None
    db.add(row)
    db.commit()
    db.refresh(row)

    with caplog.at_level(logging.WARNING, logger="app.routers.subtitles"):
        r_lookup = as_viewer.post("/api/subtitles/lookup", json=payload)
        assert r_lookup.status_code == 502
        assert r_lookup.json()["detail"]["code"] == "upstream_boom"
        assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

        caplog.clear()
        r_req = as_viewer.post("/api/subtitles/request", json=payload)
        assert r_req.status_code == 502
        assert r_req.json()["detail"]["code"] == "upstream_boom"
        req_warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(req_warnings) == 1
        assert "Subtitle request by" in req_warnings[0].getMessage()

        caplog.clear()
        r_cancel = as_viewer.post(f"/api/subtitles/{row.id}/cancel")
        assert r_cancel.status_code == 502
        assert r_cancel.json()["detail"]["code"] == "upstream_boom"
        cancel_warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(cancel_warnings) == 1
        assert "Subtitle cancel by" in cancel_warnings[0].getMessage()


def test_bare_maintenance_and_breaker_errors_map_to_503_across_routes(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")

    payload = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    }
    row = _stale_row(viewer, "od-bare-1", season=None, status="queued")
    row.media_type = "movie"
    row.tmdb_id = 329865
    row.tvdb_id = None
    db.add(row)
    db.commit()
    db.refresh(row)

    async def bare_maintenance(*_args, **_kwargs):
        raise ServiceMaintenanceError("omnisub")

    monkeypatch.setattr(subtitles, "lookup", bare_maintenance)
    monkeypatch.setattr(subtitles, "submit", bare_maintenance)
    monkeypatch.setattr(subtitles, "cancel_request", bare_maintenance)

    with caplog.at_level(logging.INFO, logger="app.routers.subtitles"):
        for path, body in (
            ("/api/subtitles/lookup", payload),
            ("/api/subtitles/request", payload),
            (f"/api/subtitles/{row.id}/cancel", None),
        ):
            res = as_viewer.post(path, json=body) if body is not None else as_viewer.post(path)
            assert res.status_code == 503
            assert res.json()["detail"]["code"] == "maintenance"
        assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
        info_messages = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO]
        assert any("Subtitle lookup by" in m and "skipped:" in m for m in info_messages)
        assert any("Subtitle request by" in m and "skipped:" in m for m in info_messages)
        assert any("Subtitle cancel by" in m and "skipped:" in m for m in info_messages)

    async def bare_breaker(*_args, **_kwargs):
        raise CircuitBreakerOpenError("omnisub", retry_after=23)

    monkeypatch.setattr(subtitles, "lookup", bare_breaker)
    monkeypatch.setattr(subtitles, "submit", bare_breaker)
    monkeypatch.setattr(subtitles, "cancel_request", bare_breaker)

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.subtitles"):
        for path, body in (
            ("/api/subtitles/lookup", payload),
            ("/api/subtitles/request", payload),
            (f"/api/subtitles/{row.id}/cancel", None),
        ):
            res = as_viewer.post(path, json=body) if body is not None else as_viewer.post(path)
            assert res.status_code == 503
            assert res.headers.get("retry-after") == "23"
            assert res.json()["detail"]["code"] == "unreachable"
        assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


def test_lookup_and_request_item_validation_422_passes_through(
    as_viewer: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    missing_tmdb = {"media_type": "movie", "title": "Arrival"}
    assert as_viewer.post("/api/subtitles/lookup", json=missing_tmdb).status_code == 422
    assert as_viewer.post("/api/subtitles/request", json=missing_tmdb).status_code == 422
