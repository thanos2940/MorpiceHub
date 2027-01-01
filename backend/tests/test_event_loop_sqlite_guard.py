"""Regression tests ensuring async SQLite call sites run off the asyncio event loop."""

from __future__ import annotations

import asyncio
import json
import threading
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from sqlmodel import Session, select

from app import media_requests, push, subtitles, watchdog
from app.db import engine, open_session, run_db, run_with_session
from app.integrations.arr import radarr
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import ensure_pulsarr_user_id, pulsarr
from app.integrations.tautulli import tautulli
from app.models import (
    Escalation,
    EscalationStatus,
    PushSubscription,
    RequestAudit,
    Role,
    SharedMutationAudit,
    User,
    WatchdogStateEntry,
)
from app.services import admin_ops
from tests.conftest import EventLoopSQLiteError, guard_event_loop_sqlite


def _seed_user(
    *,
    plex_uuid: str,
    plex_user_id: str,
    username: str,
    role: Role = Role.USER,
    locale: str = "en",
    pulsarr_user_id: str | None = None,
    tautulli_user_id: str | None = None,
) -> User:
    with open_session() as s:
        user = User(
            plex_uuid=plex_uuid,
            plex_user_id=plex_user_id,
            username=username,
            role=role,
            locale=locale,
            pulsarr_user_id=pulsarr_user_id,
            tautulli_user_id=tautulli_user_id,
        )
        s.add(user)
        s.commit()
        s.refresh(user)
        return user


def _seed_subscription(user_id: int, suffix: str = "1") -> PushSubscription:
    with open_session() as s:
        sub = PushSubscription(
            user_id=user_id,
            endpoint=f"https://push.example.test/sub/{user_id}/{suffix}",
            p256dh="BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth="tBHItJI5svbpez7KI4CCXg",
        )
        s.add(sub)
        s.commit()
        s.refresh(sub)
        return sub


# ---------------------------------------------------------------------------
# Guard self-tests & run_with_session contract tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_guard_catches_direct_sync_sqlite_on_event_loop():
    with pytest.raises(EventLoopSQLiteError):
        with guard_event_loop_sqlite():
            with Session(engine) as s:
                s.exec(select(User)).all()


@pytest.mark.asyncio
async def test_guard_catches_swallowed_exception_on_exit():
    with pytest.raises(EventLoopSQLiteError):
        with guard_event_loop_sqlite():
            try:
                with Session(engine) as s:
                    s.exec(select(User)).all()
            except Exception:
                pass


@pytest.mark.asyncio
async def test_guard_allows_run_db_and_run_with_session_none():
    loop_tid = threading.get_ident()
    worker_tids: list[int] = []

    def _query(s: Session) -> list[User]:
        worker_tids.append(threading.get_ident())
        return list(s.exec(select(User)).all())

    with guard_event_loop_sqlite():
        rows1 = await run_db(_query)
        rows2 = await run_with_session(None, _query)

    assert rows1 == []
    assert rows2 == []
    assert len(worker_tids) == 2
    assert all(tid != loop_tid for tid in worker_tids)


@pytest.mark.asyncio
async def test_run_with_session_preserves_injected_session_inline():
    loop_tid = threading.get_ident()
    seen_tids: list[int] = []
    factory_called = False

    def _unexpected_factory():
        nonlocal factory_called
        factory_called = True
        raise AssertionError("session_factory must not be called when session is injected")

    with open_session() as injected:
        result = await run_with_session(
            injected,
            lambda s: (seen_tids.append(threading.get_ident()), s is injected)[1],
            session_factory=_unexpected_factory,
        )
        assert result is True
        assert seen_tids == [loop_tid]
        assert factory_called is False
        # Session remains open and usable by the caller
        assert injected.exec(select(User)).all() == []


# ---------------------------------------------------------------------------
# 1. admin_ops.py — all async admin methods with session=None
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_ops_async_methods_offload_sqlite(monkeypatch):
    admin = _seed_user(
        plex_uuid="admin-guard-1",
        plex_user_id="101",
        username="admin_guard",
        role=Role.ADMIN,
    )
    viewer = _seed_user(
        plex_uuid="viewer-guard-1",
        plex_user_id="102",
        username="viewer_guard",
        role=Role.USER,
    )
    with open_session() as s:
        esc = Escalation(
            user_id=viewer.id,
            category="playback",
            summary="Buffering on 4K",
            status=EscalationStatus.OPEN,
        )
        s.add(esc)
        audit = SharedMutationAudit(
            user_id=admin.id,
            kind="subtitle_timing",
            media_type="movie",
            title="Inception",
            detail_json=json.dumps({"offset_ms": 500, "title": "Inception", "media_type": "movie"}),
        )
        s.add(audit)
        s.commit()
        s.refresh(esc)
        s.refresh(audit)
        esc_id = esc.id
        audit_id = audit.id

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:5000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")
    monkeypatch.setattr(subtitles, "shift_timing", AsyncMock(return_value={"ok": True}))
    monkeypatch.setattr(push, "notify_escalation", AsyncMock(return_value=None))

    async def _fake_probe():
        return {}

    async def _fake_arr_health():
        return {"radarr": [], "sonarr": [], "degraded": {}}

    with guard_event_loop_sqlite():
        counts = await admin_ops.get_attention_counts(None)
        summary = await admin_ops.get_admin_summary(None)
        health = await admin_ops.get_server_health(
            None,
            probe_integrations_fn=_fake_probe,
            arr_health_fn=_fake_arr_health,
        )
        replied = await admin_ops.reply_to_escalation(
            None,
            esc_id,
            status=EscalationStatus.RESOLVED,
            reply="Fixed the transcoder.",
        )
        reverted = await admin_ops.revert_subtitle_timing(None, admin, audit_id)
        quotas = await admin_ops.get_quotas()

    assert counts["open_escalations"] == 1
    assert summary["open_escalations"] == 1
    assert health["open_escalations"] == 1
    assert replied["status"] == "resolved"
    assert reverted["ok"] is True
    assert reverted["offset_ms"] == -500
    assert quotas["configured"] is False
    assert len(quotas["users"]) == 2


# ---------------------------------------------------------------------------
# 2. watchdog.py — async session queries & housekeeping KV persistence
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_watchdog_async_queries_and_kv_offload_sqlite(monkeypatch):
    viewer = _seed_user(
        plex_uuid="wd-viewer-1",
        plex_user_id="201",
        username="wd_user",
        role=Role.USER,
        pulsarr_user_id="p-201",
        tautulli_user_id="201",
    )
    _seed_subscription(viewer.id, "wd1")
    with open_session() as s:
        s.add(
            RequestAudit(
                user_id=viewer.id,
                media_type="movie",
                title="Expiring Movie",
                backend="pulsarr",
                result="completed",
            )
        )
        s.commit()

    state = watchdog.WatchdogState()

    # Stuck downloads notifications
    monkeypatch.setattr(
        watchdog,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "degraded": {},
                "stuck": [
                    {
                        "title": "Stuck Movie",
                        "hash": "abc123",
                        "reason": "no_seeds",
                        "severity": "critical",
                        "_tags": [],
                    }
                ],
                "active": [],
            }
        ),
    )
    monkeypatch.setattr(push, "notify_admins", AsyncMock(return_value=1))
    monkeypatch.setattr(push, "notify_user_stuck_download", AsyncMock(return_value=1))
    monkeypatch.setattr(watchdog, "_send_discord_watchdog_alert", AsyncMock(return_value=None))

    # Leaving soon notifications
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(
        maintainerr,
        "get_leaving_soon",
        AsyncMock(
            return_value=[
                {
                    "title": "Expiring Movie",
                    "media_server_id": "ms-1",
                    "days_left": 2,
                }
            ]
        ),
    )
    monkeypatch.setattr(push, "notify_user_leaving_soon", AsyncMock(return_value=1))

    # Quality coach
    now = datetime.now(UTC)
    recent_ts = (now - timedelta(days=1)).timestamp()
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")
    monkeypatch.setattr(
        tautulli,
        "get_user_history",
        AsyncMock(
            return_value=[
                {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
                {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
                {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
            ]
        ),
    )
    monkeypatch.setattr(push, "notify_user_quality_coach", AsyncMock(return_value=1))

    # Simulate app startup lifespan preloading the in-memory maintenance flag cache.
    from app.integrations.base import ensure_maintenance_state_loaded

    ensure_maintenance_state_loaded()

    with guard_event_loop_sqlite():
        await watchdog._check_stuck_downloads_notifications(state)
        leaving_sent = await watchdog._check_leaving_soon_notifications(state)
        coach_sent = await watchdog.check_quality_coach_once(now_utc=now)

    assert leaving_sent == 1
    assert coach_sent == 1

    # Verify KV entry persisted by check_quality_coach_once
    with open_session() as s:
        kv = s.get(WatchdogStateEntry, f"quality_coach:{viewer.id}")
        assert kv is not None


@pytest.mark.asyncio
async def test_watchdog_housekeeping_loop_offloads_persisted_state(monkeypatch):
    saved_called = asyncio.Event()

    async def _fake_watchdog_check_once(_state):
        return None

    async def _fake_backup_freshness(_state):
        return None

    real_save = watchdog.save_persisted_state

    def _tracked_save(st):
        real_save(st)
        saved_called.set()

    monkeypatch.setattr(watchdog, "HEALTH_INITIAL_DELAY_SECONDS", 0)
    monkeypatch.setattr(watchdog, "ARR_TAG_SYNC_INITIAL_DELAY_SECONDS", 3600)
    monkeypatch.setattr(watchdog, "QUALITY_COACH_INITIAL_DELAY_SECONDS", 3600)
    monkeypatch.setattr(watchdog, "WATCHDOG_INTERVAL_SECONDS", 3600)
    monkeypatch.setattr(watchdog, "watchdog_check_once", _fake_watchdog_check_once)
    monkeypatch.setattr(watchdog, "check_backup_freshness", _fake_backup_freshness)
    monkeypatch.setattr(watchdog, "save_persisted_state", _tracked_save)

    with guard_event_loop_sqlite():
        task = asyncio.create_task(watchdog.housekeeping_loop())
        try:
            await asyncio.wait_for(saved_called.wait(), timeout=5.0)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    with open_session() as s:
        assert s.get(WatchdogStateEntry, "alerts_v1") is not None


# ---------------------------------------------------------------------------
# 3. push.py — all seven async notification helpers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_push_all_seven_async_helpers_offload_sqlite(monkeypatch):
    admin = _seed_user(
        plex_uuid="push-admin-1",
        plex_user_id="301",
        username="push_admin",
        role=Role.ADMIN,
        locale="en",
    )
    viewer = _seed_user(
        plex_uuid="push-viewer-1",
        plex_user_id="302",
        username="push_viewer",
        role=Role.USER,
        locale="el",
    )
    _seed_subscription(admin.id, "p1")
    viewer_sub = _seed_subscription(viewer.id, "p2")

    monkeypatch.setattr(push, "_deliver", AsyncMock(return_value=(201, "")))

    with guard_event_loop_sqlite():
        assert await push.notify_test(viewer.id) == 1
        await push.notify_subtitles(viewer.id, "completed", "Dune", "", 1)
        await push.notify_subtitles(
            viewer.id,
            "completed",
            "Dune",
            "",
            2,
            locale=None,
            subscriptions=[viewer_sub],
        )
        await push.notify_escalation(viewer.id, "resolved", 10, reply="All sorted")
        await push.notify_escalation(viewer.id, "acknowledged", 11, reply=None)
        assert await push.notify_admins("Alert", "Disk low") == 1
        assert await push.notify_user_stuck_download(viewer.id, "Dune", "no_seeds") == 1
        assert await push.notify_user_leaving_soon(viewer.id, "Dune", 2) == 1
        assert await push.notify_user_quality_coach(viewer.id, reason="cap") == 1


# ---------------------------------------------------------------------------
# 4. media_requests.py & pulsarr.py — all async SQLite call sites with session=None
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_media_requests_and_pulsarr_offload_sqlite(monkeypatch):
    viewer = _seed_user(
        plex_uuid="mr-viewer-1",
        plex_user_id="401",
        username="mr_viewer",
        role=Role.USER,
        pulsarr_user_id=None,
    )

    # ensure_pulsarr_user_id
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(pulsarr, "find_user", AsyncMock(return_value={"id": "p-401"}))
    async def _none(*_args, **_kwargs):
        return None

    async def _zero_held(*_args, **_kwargs):
        return {"movie": 0, "show": 0}

    async def _empty_list(*_args, **_kwargs):
        return []

    monkeypatch.setattr(pulsarr, "get_quota_status", _none)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", _zero_held)
    monkeypatch.setattr(pulsarr, "get_user_watchlist", _empty_list)

    from app.integrations.base import ensure_maintenance_state_loaded

    ensure_maintenance_state_loaded()

    # Watchlist submit & remove
    monkeypatch.setattr(plex_discover, "add_to_watchlist", AsyncMock(return_value=True))
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", AsyncMock(return_value=True))

    # Radarr auto-search
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(
            return_value={
                "ok": True,
                "action": "search_triggered",
                "title": "Dune",
                "year": 2021,
                "tmdb_id": 438631,
                "has_file": False,
                "already_existed": False,
            }
        ),
    )

    with guard_event_loop_sqlite():
        pid = await ensure_pulsarr_user_id(viewer, None)
        submit_res = await media_requests.submit_watchlist_request(
            viewer,
            None,
            rating_key="rk-dune-1",
            title="Dune",
            media_type="movie",
            plex_token="tok-1",
            year=2021,
            refresh_audit=True,
        )
        allowed = await media_requests.is_library_item_research_allowed(
            viewer,
            None,
            client=radarr,
            resolved_type="movie",
            library_item={"id": 99, "title": "Dune", "tags": []},
            item_title="Dune",
            rating_key="rk-dune-1",
        )
        dispatch_res = await media_requests.dispatch_arr_auto_search(
            viewer,
            None,
            resolved_type="movie",
            title="Dune",
            year=2021,
            tmdb_id=438631,
            request_id=submit_res["audit"].id,
        )
        await media_requests.remove_watchlist_request(
            viewer,
            None,
            rating_key="rk-dune-1",
            plex_token="tok-1",
            title="Dune",
        )

    assert pid == "p-401"
    assert submit_res["ok"] is True
    assert allowed is True
    assert dispatch_res["is_ok"] is True

    with open_session() as s:
        refreshed_user = s.get(User, viewer.id)
        assert refreshed_user is not None
        assert refreshed_user.pulsarr_user_id == "p-401"
        audit_row = s.get(RequestAudit, submit_res["audit"].id)
        assert audit_row is not None
        assert audit_row.result == "cancelled"
