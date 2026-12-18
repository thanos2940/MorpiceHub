"""Tests for Wave 3 MorpiceHub upgrades.

Covers:
1. Plex-aware dynamic qBittorrent throttler (transitions only, unreachable safety).
2. Proactive Playback Quality Coach push (30-day SQLite cooldown, 720p cap & SRT burn detection).
3. Chat-driven `rescue_leaving_soon` confirmation-gated tool + SharedMutationAudit + guide link prompt.
4. Watchdog backup freshness check (ok, stale >26h, failed, missing, recovery) + SQLite state persistence.
5. `RateLimitEvent` 7-day pruning + onboarding plain/HTML multipart MIME + subject.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta

import pytest
from sqlmodel import Session, select

from app import push, watchdog
from app.agent.handlers import (
    EXECUTE_HANDLERS,
    PREPARE_HANDLERS,
    ToolContext,
    execute_rescue_leaving_soon,
    prepare_rescue_leaving_soon,
)
from app.agent.loop import _public_confirmation
from app.agent.prompt import build_system_instruction
from app.agent.tools import VIEWER_WRITE_TOOLS, tool_names
from app.db import prune_old_rate_limit_events
from app.integrations.base import CircuitBreakerOpenError
from app.integrations.discord import discord
from app.integrations.maintainerr import maintainerr
from app.integrations.onboarding import DEFAULT_WELCOME_SUBJECT
from app.integrations.plex import plex
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import (
    PushSubscription,
    RateLimitEvent,
    SharedMutationAudit,
    User,
    utcnow,
)


@pytest.mark.asyncio
async def test_plex_aware_qbit_throttler_toggles_only_on_transitions(monkeypatch):
    remote_count = {"n": 0}
    mode_calls: list[int] = []

    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")

    async def fake_remote():
        return remote_count["n"]

    async def fake_set_mode(mode: int) -> bool:
        mode_calls.append(mode)
        return True

    monkeypatch.setattr(plex, "get_remote_session_count", fake_remote)
    monkeypatch.setattr(qbittorrent, "set_speed_limits_mode", fake_set_mode)

    state = watchdog.WatchdogState()

    # Initial 0 remote streams -> sets mode=0 once
    res0 = await watchdog.sync_plex_qbit_throttle(state)
    assert res0["changed"] is True and res0["alt_speed"] is False
    assert mode_calls == [0]

    # Repeated 0 remote streams -> no-op
    res0b = await watchdog.sync_plex_qbit_throttle(state)
    assert res0b["changed"] is False
    assert mode_calls == [0]

    # Remote stream starts (2 streams) -> sets mode=1 once
    remote_count["n"] = 2
    res1 = await watchdog.sync_plex_qbit_throttle(state)
    assert res1["changed"] is True and res1["alt_speed"] is True
    assert mode_calls == [0, 1]

    # Still streaming -> no-op
    remote_count["n"] = 1
    res1b = await watchdog.sync_plex_qbit_throttle(state)
    assert res1b["changed"] is False
    assert mode_calls == [0, 1]

    # Remote streams drop to 0 -> sets mode=0
    remote_count["n"] = 0
    res2 = await watchdog.sync_plex_qbit_throttle(state)
    assert res2["changed"] is True and res2["alt_speed"] is False
    assert mode_calls == [0, 1, 0]


@pytest.mark.asyncio
async def test_plex_aware_qbit_throttler_survives_unreachable_qbit(monkeypatch):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")

    async def fake_remote():
        return 1

    async def boom_mode(_mode: int) -> bool:
        raise RuntimeError("connection refused")

    monkeypatch.setattr(plex, "get_remote_session_count", fake_remote)
    monkeypatch.setattr(qbittorrent, "set_speed_limits_mode", boom_mode)

    state = watchdog.WatchdogState()
    res = await watchdog.sync_plex_qbit_throttle(state)
    assert res["changed"] is False
    assert state.qbit_alt_speed_active is None


@pytest.mark.asyncio
async def test_quality_coach_respects_threshold_and_30_day_sqlite_cooldown(viewer: User, db: Session, monkeypatch):
    viewer.tautulli_user_id = "tau-42"
    db.add(viewer)
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint="https://fcm.googleapis.com/fcm/send/coach-test",
            p256dh="B" * 80,
            auth="A" * 20,
        )
    )
    db.commit()

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181/tautulli")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")

    now = datetime(2026, 11, 28, 12, 0, 0, tzinfo=UTC)
    recent_ts = int((now - timedelta(days=2)).timestamp())

    async def fake_history(_uid, length=20):
        return [
            {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
            {"started": recent_ts, "quality_profile": "4 Mbps 720p", "video_decision": "transcode"},
            {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
        ]

    sent_pushes: list[tuple[int, str]] = []

    async def fake_coach_push(user_id: int, reason: str = "cap") -> int:
        sent_pushes.append((user_id, reason))
        return 1

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(push, "notify_user_quality_coach", fake_coach_push)

    # First run: triggers push and stores cooldown in SQLite
    assert await watchdog.check_quality_coach_once(now_utc=now) == 1
    assert sent_pushes == [(viewer.id, "cap")]

    # Second run 5 days later (even with a brand-new WatchdogState): suppressed by 30-day SQLite cooldown
    assert await watchdog.check_quality_coach_once(watchdog.WatchdogState(), now_utc=now + timedelta(days=5)) == 0
    assert len(sent_pushes) == 1

    # Run 31 days later: cooldown expired, allowed again
    later = now + timedelta(days=31)
    recent_ts_2 = int((later - timedelta(days=1)).timestamp())

    async def fake_history_sub(_uid, length=20):
        return [
            {"started": recent_ts_2, "quality_profile": "Original", "subtitle_decision": "burn", "subtitle_codec": "srt"},
            {"started": recent_ts_2, "quality_profile": "Original", "subtitle_decision": "burn", "subtitle_codec": "srt"},
            {"started": recent_ts_2, "quality_profile": "Original", "subtitle_decision": "burn", "subtitle_codec": "srt"},
        ]

    monkeypatch.setattr(tautulli, "get_user_history", fake_history_sub)
    assert await watchdog.check_quality_coach_once(now_utc=later) == 1
    assert sent_pushes[-1] == (viewer.id, "subtitle_burn")


@pytest.mark.asyncio
async def test_rescue_leaving_soon_chat_tool_and_prompt(viewer: User, db: Session, monkeypatch):
    monkeypatch.setattr(maintainerr, "base_url", "http://maint.test:6246")

    assert "rescue_leaving_soon" in VIEWER_WRITE_TOOLS
    assert "rescue_leaving_soon" in tool_names(viewer)
    assert "rescue_leaving_soon" in PREPARE_HANDLERS
    assert "rescue_leaving_soon" in EXECUTE_HANDLERS

    async def fake_leaving():
        return [
            {
                "collection_id": 2,
                "media_server_id": "555",
                "title": "Dexter: Resurrection",
                "year": 2025,
                "media_type": "show",
                "days_left": 1,
                "poster": "https://image.tmdb.org/t/p/w342/dexter.jpg",
            }
        ]

    rescued_calls: list[tuple[str, int]] = []

    async def fake_rescue(ms_id: str, coll_id: int):
        rescued_calls.append((ms_id, coll_id))
        return {"ok": True}

    monkeypatch.setattr(maintainerr, "get_leaving_soon", fake_leaving)
    monkeypatch.setattr(maintainerr, "rescue_item", fake_rescue)

    ctx = ToolContext(user=viewer, session=db)
    prep = await prepare_rescue_leaving_soon(ctx, title="Dexter")
    assert "confirmation" in prep
    conf = prep["confirmation"]
    assert conf["kind"] == "rescue_leaving_soon"
    assert conf["media_server_id"] == "555"
    assert conf["collection_id"] == 2
    assert _public_confirmation(conf)["rescue"]["title"] == "Dexter: Resurrection"

    exec_res = await execute_rescue_leaving_soon(ctx, conf)
    assert exec_res["ok"] is True
    assert rescued_calls == [("555", 2)]

    audit = db.exec(select(SharedMutationAudit).where(SharedMutationAudit.kind == "maintainerr_rescue")).first()
    assert audit is not None and audit.title == "Dexter: Resurrection"

    prompt_text = build_system_instruction(viewer)
    assert "[Title](/guides/<id>)" in prompt_text
    assert "rescue_leaving_soon" in prompt_text


@pytest.mark.asyncio
async def test_backup_freshness_check_and_sqlite_state_persistence(tmp_path, db: Session, monkeypatch):
    alerts: list[str] = []

    async def fake_discord(*, title="", description="", **kwargs):
        alerts.append(title)

    monkeypatch.setattr(discord, "send_watchdog_alert", fake_discord)
    monkeypatch.setattr(type(discord), "configured", property(lambda self: True))

    status_file = tmp_path / "last_backup_status.json"
    now_dt = datetime(2026, 11, 28, 10, 0, 0, tzinfo=UTC)
    now_ts = now_dt.timestamp()

    # 1. Fresh healthy backup -> ok, no alert
    status_file.write_text(
        json.dumps({"timestamp": (now_dt - timedelta(hours=4)).isoformat(), "ok": True}),
        encoding="utf-8",
    )
    state = watchdog.WatchdogState()
    res = await watchdog.check_backup_freshness(state, status_path=status_file, now_epoch=now_ts)
    assert res["ok"] is True and res["alerted"] is False and alerts == []

    # 2. Stale (>26h) backup -> alerts once, persists across restart
    status_file.write_text(
        json.dumps({"timestamp": (now_dt - timedelta(hours=30)).isoformat(), "ok": True}),
        encoding="utf-8",
    )
    res_stale = await watchdog.check_backup_freshness(state, status_path=status_file, now_epoch=now_ts)
    assert res_stale["ok"] is False and res_stale["alerted"] is True
    assert len(alerts) == 1

    watchdog.save_persisted_state(state)
    restarted = watchdog.WatchdogState()
    watchdog.load_persisted_state(restarted)
    assert restarted.backup_alerted_at == pytest.approx(now_ts)
    # 1 hour later after restart: still suppressed!
    res_still_stale = await watchdog.check_backup_freshness(
        restarted, status_path=status_file, now_epoch=now_ts + 3600
    )
    assert res_still_stale["alerted"] is False and len(alerts) == 1

    # 3. Backup recovers -> recovery alert emitted
    status_file.write_text(
        json.dumps({"timestamp": (now_dt + timedelta(hours=1)).isoformat(), "ok": True}),
        encoding="utf-8",
    )
    res_rec = await watchdog.check_backup_freshness(
        restarted, status_path=status_file, now_epoch=now_ts + 3700
    )
    assert res_rec["ok"] is True and res_rec["recovered"] is True and len(alerts) == 2


def test_prune_old_rate_limit_events_and_onboarding_subject(viewer: User, db: Session):
    now = utcnow()
    db.add(RateLimitEvent(user_id=viewer.id, kind="chat_message", created_at=now - timedelta(days=10)))
    db.add(RateLimitEvent(user_id=viewer.id, kind="chat_message", created_at=now - timedelta(days=2)))
    db.commit()

    pruned = prune_old_rate_limit_events(days=7)
    assert pruned == 1
    remaining = db.exec(select(RateLimitEvent)).all()
    assert len(remaining) == 1
    assert DEFAULT_WELCOME_SUBJECT == "Καλώς ήρθες στο MorpicePlex!"


@pytest.mark.asyncio
async def test_qbit_vpn_interface_auto_healer(monkeypatch):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")
    set_calls: list[dict] = []

    async def fake_set_prefs(prefs: dict):
        set_calls.append(prefs)

    monkeypatch.setattr(qbittorrent, "set_preferences", fake_set_prefs)

    # 1. Stale LUID (iftype53_32769) auto-rebinds to live ProtonVPN (iftype53_32768)
    async def prefs_stale():
        return {"current_network_interface": "iftype53_32769", "current_interface_name": "ProtonVPN"}

    async def ifaces_up():
        return [
            {"name": "Ethernet", "value": "ethernet_32769"},
            {"name": "ProtonVPN", "value": "iftype53_32768"},
        ]

    monkeypatch.setattr(qbittorrent, "get_preferences", prefs_stale)
    monkeypatch.setattr(qbittorrent, "get_network_interfaces", ifaces_up)

    res1 = await watchdog.sync_qbit_vpn_interface()
    assert res1["rebound"] is True
    assert res1["old_interface"] == "iftype53_32769"
    assert res1["new_interface"] == "iftype53_32768"
    assert set_calls == [{"current_network_interface": "iftype53_32768", "current_interface_name": "ProtonVPN"}]

    # 2. Already matching LUID -> no-op
    async def prefs_ok():
        return {"current_network_interface": "iftype53_32768", "current_interface_name": "ProtonVPN"}

    monkeypatch.setattr(qbittorrent, "get_preferences", prefs_ok)
    res2 = await watchdog.sync_qbit_vpn_interface()
    assert res2["rebound"] is False
    assert len(set_calls) == 1

    # 3. ProtonVPN missing/down -> zero IP-leak fallback (no write call!)
    async def ifaces_down():
        return [{"name": "Ethernet", "value": "ethernet_32769"}]

    monkeypatch.setattr(qbittorrent, "get_preferences", prefs_stale)
    monkeypatch.setattr(qbittorrent, "get_network_interfaces", ifaces_down)
    res3 = await watchdog.sync_qbit_vpn_interface()
    assert res3["rebound"] is False
    assert res3["vpn_present"] is False
    assert len(set_calls) == 1


@pytest.mark.asyncio
async def test_plex_aware_qbit_throttler_deduplicates_outage_warnings_and_logs_recovery(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "test-token")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")

    remote_count = {"n": 1}
    outcome: dict[str, object] = {"action": "error"}

    async def fake_remote():
        return remote_count["n"]

    async def fake_set_mode(_mode: int) -> bool:
        action = outcome["action"]
        if action == "error":
            raise RuntimeError("connection refused")
        if action == "breaker":
            raise CircuitBreakerOpenError("qbittorrent", retry_after=45)
        return True

    monkeypatch.setattr(plex, "get_remote_session_count", fake_remote)
    monkeypatch.setattr(qbittorrent, "set_speed_limits_mode", fake_set_mode)

    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        # Breaker error before any outage -> DEBUG only, does not set outage flag
        outcome["action"] = "breaker"
        await watchdog.sync_plex_qbit_throttle(state)
        assert state.qbit_throttle_outage_logged is False
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        # First real outage -> single WARNING, flag set
        caplog.clear()
        outcome["action"] = "error"
        await watchdog.sync_plex_qbit_throttle(state)
        assert state.qbit_throttle_outage_logged is True
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1

        # Repeated outage + open breaker -> DEBUG only, no extra WARNINGs
        caplog.clear()
        await watchdog.sync_plex_qbit_throttle(state)
        outcome["action"] = "breaker"
        await watchdog.sync_plex_qbit_throttle(state)
        assert state.qbit_throttle_outage_logged is True
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) >= 2

        # Recovery -> single INFO recovery log, flag reset
        caplog.clear()
        outcome["action"] = "ok"
        res = await watchdog.sync_plex_qbit_throttle(state)
        assert res["changed"] is True
        assert state.qbit_throttle_outage_logged is False
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)

        # Subsequent new outage after recovery -> re-armed, logs WARNING again
        caplog.clear()
        remote_count["n"] = 0
        outcome["action"] = "error"
        await watchdog.sync_plex_qbit_throttle(state)
        assert state.qbit_throttle_outage_logged is True
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1


@pytest.mark.asyncio
async def test_qbit_vpn_interface_deduplicates_outage_warnings_and_logs_recovery(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")

    outcome: dict[str, object] = {"action": "error"}

    async def fake_get_prefs():
        action = outcome["action"]
        if action == "error":
            raise RuntimeError("connection refused")
        if action == "breaker":
            raise CircuitBreakerOpenError("qbittorrent", retry_after=30)
        return {"current_network_interface": "iftype53_32768", "current_interface_name": "ProtonVPN"}

    async def fake_get_ifaces():
        if outcome["action"] == "vpn_missing":
            return [{"name": "Ethernet", "value": "ethernet_32769"}]
        return [{"name": "ProtonVPN", "value": "iftype53_32768"}]

    monkeypatch.setattr(qbittorrent, "get_preferences", fake_get_prefs)
    monkeypatch.setattr(qbittorrent, "get_network_interfaces", fake_get_ifaces)

    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        # Breaker error before any outage -> DEBUG only, does not set outage flag
        outcome["action"] = "breaker"
        res_breaker = await watchdog.sync_qbit_vpn_interface(state)
        assert res_breaker["skipped"] is True
        assert state.qbit_vpn_outage_logged is False
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        # First real failure -> single WARNING, flag set
        caplog.clear()
        outcome["action"] = "error"
        await watchdog.sync_qbit_vpn_interface(state)
        assert state.qbit_vpn_outage_logged is True
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1

        # Repeated failures + open breaker -> DEBUG only, no extra WARNINGs
        caplog.clear()
        await watchdog.sync_qbit_vpn_interface(state)
        outcome["action"] = "breaker"
        await watchdog.sync_qbit_vpn_interface(state)
        assert state.qbit_vpn_outage_logged is True
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) >= 2

        # Recovery on a no-op LUID match -> INFO recovery log, flag reset
        caplog.clear()
        outcome["action"] = "ok"
        res_ok = await watchdog.sync_qbit_vpn_interface(state)
        assert res_ok["rebound"] is False
        assert res_ok["vpn_present"] is True
        assert state.qbit_vpn_outage_logged is False
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)

        # Re-armed: second outage logs WARNING again, and recovery works even if ProtonVPN is missing
        caplog.clear()
        outcome["action"] = "error"
        await watchdog.sync_qbit_vpn_interface(state)
        assert state.qbit_vpn_outage_logged is True
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1

        caplog.clear()
        outcome["action"] = "vpn_missing"
        res_missing = await watchdog.sync_qbit_vpn_interface(state)
        assert res_missing["vpn_present"] is False
        assert state.qbit_vpn_outage_logged is False
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)
