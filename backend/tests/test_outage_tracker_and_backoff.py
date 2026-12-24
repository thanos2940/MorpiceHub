"""Unit tests for shared OutageTracker, AdaptiveBackoff, and poller/probe integration."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import respx
from sqlmodel import Session

from app import media_requests, push, subtitles, watchdog
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    set_service_maintenance,
)
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, RequestAudit, Role, SubtitleRequest, User, utcnow
from app.resilience import AdaptiveBackoff, OutageTracker, run_adaptive_poll_loop


# ---------------------------------------------------------------------------
# 1. OutageTracker & AdaptiveBackoff unit tests
# ---------------------------------------------------------------------------


def test_outage_tracker_transitions_and_rearming(caplog: pytest.LogCaptureFixture):
    tracker = OutageTracker()
    logger = logging.getLogger("test.outage.tracker")

    with caplog.at_level(logging.DEBUG, logger="test.outage.tracker"):
        # Healthy recovery is a silent no-op.
        assert tracker.record_recovery("svc", logger, "recovered") is False
        assert caplog.records == []

        # First failure -> WARNING, marks key degraded.
        assert tracker.record_failure(
            "svc",
            logger,
            "svc failed: %s",
            "boom",
            repeat_message="svc still failing: %s",
        ) is True
        assert tracker.is_in_outage("svc") is True
        assert [r.levelno for r in caplog.records] == [logging.WARNING]

        # Repeated failures -> DEBUG only.
        caplog.clear()
        assert tracker.record_failure(
            "svc",
            logger,
            "svc failed: %s",
            "boom2",
            repeat_message="svc still failing: %s",
        ) is False
        assert tracker.is_in_outage("svc") is True
        assert [r.levelno for r in caplog.records] == [logging.DEBUG]
        assert "still failing" in caplog.records[0].message

        # Recovery -> single INFO and cleared.
        caplog.clear()
        assert tracker.record_recovery("svc", logger, "svc recovered") is True
        assert tracker.is_in_outage("svc") is False
        assert [r.levelno for r in caplog.records] == [logging.INFO]

        # Second recovery -> silent no-op.
        caplog.clear()
        assert tracker.record_recovery("svc", logger, "svc recovered") is False
        assert caplog.records == []

        # Re-armed: new failure emits WARNING again.
        assert tracker.record_failure("svc", logger, "svc failed again") is True
        assert [r.levelno for r in caplog.records] == [logging.WARNING]

        # Silent clear removes key without logging.
        caplog.clear()
        tracker.clear("svc")
        assert tracker.is_in_outage("svc") is False
        assert caplog.records == []


def test_adaptive_backoff_growth_cap_overflow_and_reset():
    backoff = AdaptiveBackoff(base_seconds=15, max_seconds=300)
    assert backoff.current_delay() == 15.0
    assert backoff.record_failure() == 30.0
    assert backoff.record_failure() == 60.0
    assert backoff.record_failure() == 120.0
    assert backoff.record_failure() == 240.0
    assert backoff.record_failure() == 300.0
    assert backoff.record_failure() == 300.0

    # Large failure count must not raise OverflowError.
    for _ in range(200):
        assert backoff.record_failure() == 300.0

    # Reset restores base interval immediately.
    backoff.reset()
    assert backoff.consecutive_failures == 0
    assert backoff.current_delay() == 15.0

    # Dynamic base_seconds override is respected.
    assert backoff.record_failure(base_seconds=20) == 40.0


@pytest.mark.asyncio
async def test_run_adaptive_poll_loop_backoff_degraded_recovery_and_dynamic_interval(
    caplog: pytest.LogCaptureFixture,
):
    tracker = OutageTracker()
    logger = logging.getLogger("test.adaptive.poll.loop")
    sleeps: list[float] = []
    state = {"base": 10.0, "degraded": False, "idx": 0}
    # Plan:
    # 1. exception -> WARNING, backoff 10 -> 20
    # 2. exception -> DEBUG, backoff 20 -> 40
    # 3. degraded ok -> INFO recovery, backoff 40 -> 50 (capped at 50)
    # 4. healthy ok + update base interval to 15 -> reset backoff to new base (15)
    # 5. degraded ok -> backoff 15 -> 30
    # 6. healthy ok -> reset backoff to 15
    plan = ["error", "error", "degraded", "ok_change_base", "degraded", "ok"]

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) > len(plan):
            raise asyncio.CancelledError

    async def fake_tick() -> None:
        action = plan[state["idx"]]
        state["idx"] += 1
        if action == "error":
            state["degraded"] = False
            raise RuntimeError(f"boom-{state['idx']}")
        if action == "degraded":
            state["degraded"] = True
            return
        if action == "ok_change_base":
            state["degraded"] = False
            state["base"] = 15.0
            return
        state["degraded"] = False

    with caplog.at_level(logging.DEBUG, logger="test.adaptive.poll.loop"):
        with pytest.raises(asyncio.CancelledError):
            await run_adaptive_poll_loop(
                fake_tick,
                get_base_interval=lambda: state["base"],
                max_backoff_seconds=50.0,
                outages=tracker,
                outage_key="worker",
                logger=logger,
                is_degraded=lambda: state["degraded"],
                failure_message="Worker poll failed: %s",
                repeat_failure_message="Worker poll still failing: %s",
                recovery_message="Worker poll recovered",
                sleep=fake_sleep,
            )

    # Sleep schedule:
    # before tick 1: 10.0 (base=10, failures=0)
    # after tick 1 (error): 20.0 (base=10, failures=1)
    # after tick 2 (error): 40.0 (base=10, failures=2)
    # after tick 3 (degraded): 50.0 (base=10, failures=3 -> capped at 50)
    # after tick 4 (ok + base=15): 15.0 (reset, dynamic base=15)
    # after tick 5 (degraded): 30.0 (base=15, failures=1)
    # after tick 6 (ok): 15.0 (reset, base=15)
    assert sleeps == [10.0, 20.0, 40.0, 50.0, 15.0, 30.0, 15.0]
    assert tracker.is_in_outage("worker") is False

    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    debugs = [r for r in caplog.records if r.levelno == logging.DEBUG]
    infos = [r for r in caplog.records if r.levelno == logging.INFO]
    assert len(warnings) == 1
    assert "Worker poll failed: boom-1" in warnings[0].message
    assert len(debugs) == 1
    assert "Worker poll still failing: boom-2" in debugs[0].message
    assert len(infos) == 1
    assert "Worker poll recovered" in infos[0].message


@pytest.mark.asyncio
async def test_run_adaptive_poll_loop_propagates_cancellation_without_logging_outage(
    caplog: pytest.LogCaptureFixture,
):
    tracker = OutageTracker()
    logger = logging.getLogger("test.adaptive.poll.cancel")
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    async def cancelling_tick() -> None:
        raise asyncio.CancelledError

    with caplog.at_level(logging.DEBUG, logger="test.adaptive.poll.cancel"):
        with pytest.raises(asyncio.CancelledError):
            await run_adaptive_poll_loop(
                cancelling_tick,
                get_base_interval=lambda: 12.0,
                max_backoff_seconds=60.0,
                outages=tracker,
                outage_key="cancel_worker",
                logger=logger,
                is_degraded=lambda: False,
                failure_message="Worker poll failed: %s",
                repeat_failure_message="Worker poll still failing: %s",
                recovery_message="Worker poll recovered",
                sleep=fake_sleep,
            )

    assert sleeps == [12.0]
    assert tracker.is_in_outage("cancel_worker") is False
    assert caplog.records == []


# ---------------------------------------------------------------------------
# 2. ServiceClient.probe() transition logging
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_service_client_probe_transition_logging_and_maintenance(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-secret")

    mode = {"state": "fail"}

    def handler(_request: httpx.Request) -> httpx.Response:
        if mode["state"] == "fail":
            return httpx.Response(503, text="upstream down")
        return httpx.Response(200, json={"version": "5.0.0"})

    respx.get("http://radarr.test:7878/api/v3/system/status").mock(side_effect=handler)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.base"):
        # First failure -> 1 WARNING.
        r1 = await radarr.probe()
        assert r1["reachable"] is False
        assert r1["error_code"] == "http_error"
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1

        # Subsequent failures -> DEBUG only (zero additional WARNINGs).
        caplog.clear()
        r2 = await radarr.probe()
        r3 = await radarr.probe()
        assert r2["reachable"] is False
        assert r3["reachable"] is False
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) >= 2

        # Recovery -> 1 INFO log (and reset circuit breaker if opened).
        caplog.clear()
        radarr.breaker.reset()
        mode["state"] = "ok"
        r4 = await radarr.probe()
        assert r4["reachable"] is True
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)

        # Second healthy probe -> silent.
        caplog.clear()
        r5 = await radarr.probe()
        assert r5["reachable"] is True
        assert [r for r in caplog.records if r.levelno >= logging.INFO] == []

        # Maintenance mode -> zero warnings.
        caplog.clear()
        set_service_maintenance("radarr", True)
        r_maint = await radarr.probe()
        assert r_maint["maintenance"] is True
        assert r_maint["error_code"] == "maintenance_mode"
        assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
async def test_service_client_probe_open_breaker_skips_outage_tracker_and_logs_debug(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-secret")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omnisub-secret")

    for client in (radarr, omnisub):
        client._probe_outages.clear(client.name)
        client.breaker.reset()
        for _ in range(client.breaker.threshold):
            client.breaker.record_failure()
        assert client.breaker.state == "open"
        assert client._probe_outages.is_in_outage(client.name) is False

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.integrations.base"):
        r_radarr = await radarr.probe()
        r_omnisub = await omnisub.probe()

    for client, result in ((radarr, r_radarr), (omnisub, r_omnisub)):
        assert result["reachable"] is False
        assert result["maintenance"] is False
        assert result["error_code"] == "circuit_breaker_open"
        assert result["status_code"] is None
        assert result["latency_ms"] is None
        assert client._probe_outages.is_in_outage(client.name) is False

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert any(
        r.levelno == logging.DEBUG and "radarr health probe skipped (circuit breaker open)" in r.message
        for r in caplog.records
    )
    assert any(
        r.levelno == logging.DEBUG and "omnisub health probe skipped (circuit breaker open)" in r.message
        for r in caplog.records
    )


# ---------------------------------------------------------------------------
# 3. Watchdog passes: transition logging and CircuitBreakerOpenError skips
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_watchdog_stuck_downloads_pass_deduplicates_and_skips_breaker(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    admin_alerts: list[str] = []

    async def fake_notify_admins(**kwargs):
        admin_alerts.append(kwargs["body"])
        return 1

    monkeypatch.setattr(push, "notify_admins", fake_notify_admins)

    stuck_radarr_item = {
        "hash": "rad-hash-1",
        "title": "Dune",
        "media_type": "movie",
        "stuck": True,
        "needs_owner": True,
        "stuck_reason": "stalled",
        "_tags": [10],
    }
    stuck_sonarr_item = {
        "hash": "son-hash-1",
        "title": "Andor",
        "media_type": "show",
        "stuck": True,
        "needs_owner": True,
        "stuck_reason": "import_failed",
        "_tags": [20],
    }

    mode = {"action": "breaker"}

    async def fake_telemetry(_user, *, include_tags=False):
        if mode["action"] == "breaker":
            return {
                "available": False,
                "downloads": [],
                "degraded": {
                    "radarr": "[radarr] circuit breaker open (retry in 30s)",
                    "sonarr": "[sonarr] circuit breaker open (retry in 30s)",
                },
                "reason": "Radarr is not responding; Sonarr is not responding",
            }
        if mode["action"] == "maint":
            return {
                "available": False,
                "maintenance": True,
                "downloads": [],
                "reason": "Radarr is in maintenance mode; Sonarr is in maintenance mode",
            }
        if mode["action"] == "error":
            return {
                "available": False,
                "downloads": [],
                "degraded": {"radarr": "[radarr] HTTP 503", "sonarr": "[sonarr] HTTP 503"},
                "reason": "Radarr is not responding; Sonarr is not responding",
            }
        if mode["action"] == "partial_degraded":
            return {
                "available": True,
                "downloads": [stuck_sonarr_item],
                "degraded": {"radarr": "[radarr] HTTP 503"},
                "reason": "Radarr is not responding",
            }
        if mode["action"] == "recovered_same":
            return {
                "available": True,
                "downloads": [stuck_radarr_item, stuck_sonarr_item],
            }
        return {"available": True, "downloads": []}

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    state = watchdog.WatchdogState()
    state.notified_admin_stuck.add("rad-hash-1:stalled")
    state.notified_user_stuck.add("42:rad-hash-1:stalled")

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        # Open circuit breakers on all services -> DEBUG only, dedup preserved.
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)
        assert "rad-hash-1:stalled" in state.notified_admin_stuck
        assert "42:rad-hash-1:stalled" in state.notified_user_stuck

        # Maintenance mode -> DEBUG only, dedup preserved.
        caplog.clear()
        mode["action"] = "maint"
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "maintenance" in r.message for r in caplog.records)
        assert "rad-hash-1:stalled" in state.notified_admin_stuck
        assert "42:rad-hash-1:stalled" in state.notified_user_stuck

        # Real outage -> 1 WARNING on transition, DEBUG on repeat, dedup preserved.
        caplog.clear()
        mode["action"] = "error"
        await watchdog._check_stuck_downloads_notifications(state)
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert "rad-hash-1:stalled" in state.notified_admin_stuck
        assert "42:rad-hash-1:stalled" in state.notified_user_stuck

        caplog.clear()
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        # Partial degradation (Sonarr healthy, Radarr degraded): alerts newly stuck Sonarr item,
        # emits NO false recovery log, and skips pruning existing Radarr dedup keys.
        caplog.clear()
        mode["action"] = "partial_degraded"
        sent = await watchdog._check_stuck_downloads_notifications(state)
        assert sent == 1
        assert admin_alerts == ["Andor"]
        assert not any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)
        assert state.outages.is_in_outage("stuck_downloads") is True
        assert {"rad-hash-1:stalled", "son-hash-1:import_failed"} <= state.notified_admin_stuck
        assert "42:rad-hash-1:stalled" in state.notified_user_stuck

        # Full recovery with both items still stuck -> 1 INFO recovery log, ZERO duplicate alerts.
        caplog.clear()
        mode["action"] = "recovered_same"
        sent = await watchdog._check_stuck_downloads_notifications(state)
        assert sent == 0
        assert admin_alerts == ["Andor"]
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)
        assert state.outages.is_in_outage("stuck_downloads") is False

        # Healthy pass with empty downloads -> prunes both admin and user dedup sets.
        caplog.clear()
        mode["action"] = "ok"
        await watchdog._check_stuck_downloads_notifications(state)
        assert state.notified_admin_stuck == set()
        assert state.notified_user_stuck == set()


@pytest.mark.asyncio
async def test_watchdog_pending_approvals_pass_deduplicates_and_skips_breaker(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    mode = {"action": "breaker"}

    async def fake_approvals():
        if mode["action"] == "breaker":
            raise CircuitBreakerOpenError("pulsarr", retry_after=25)
        if mode["action"] == "error":
            raise RuntimeError("pulsarr timeout")
        return []

    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", fake_approvals)
    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        await watchdog._check_pending_approvals_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        caplog.clear()
        mode["action"] = "error"
        await watchdog._check_pending_approvals_notifications(state)
        await watchdog._check_pending_approvals_notifications(state)
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        caplog.clear()
        mode["action"] = "ok"
        await watchdog._check_pending_approvals_notifications(state)
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_watchdog_leaving_soon_pass_deduplicates_and_skips_breaker(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")

    mode = {"action": "breaker"}

    async def fake_leaving():
        if mode["action"] == "breaker":
            raise CircuitBreakerOpenError("maintainerr", retry_after=40)
        if mode["action"] == "error":
            raise RuntimeError("maintainerr down")
        return []

    monkeypatch.setattr(maintainerr, "get_leaving_soon", fake_leaving)
    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        await watchdog._check_leaving_soon_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        caplog.clear()
        mode["action"] = "error"
        await watchdog._check_leaving_soon_notifications(state)
        await watchdog._check_leaving_soon_notifications(state)
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        caplog.clear()
        mode["action"] = "ok"
        await watchdog._check_leaving_soon_notifications(state)
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_watchdog_arr_searchable_tags_deduplicates_and_skips_breaker(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    mode = {"action": "breaker"}

    async def fake_sync():
        if mode["action"] == "breaker":
            raise CircuitBreakerOpenError("radarr", retry_after=20)
        if mode["action"] == "error":
            raise RuntimeError("radarr offline")
        return 2

    monkeypatch.setattr(radarr, "ensure_library_searchable_tags", fake_sync)

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        assert await watchdog.ensure_arr_searchable_tags_once() == {"radarr": 0, "sonarr": 0}
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        caplog.clear()
        mode["action"] = "error"
        await watchdog.ensure_arr_searchable_tags_once()
        await watchdog.ensure_arr_searchable_tags_once()
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        caplog.clear()
        mode["action"] = "ok"
        assert await watchdog.ensure_arr_searchable_tags_once() == {"radarr": 2, "sonarr": 0}
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


# ---------------------------------------------------------------------------
# 4. Subtitle polling: breaker skip, batch deduplication, 404 preservation, backoff
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_subtitles_refresh_many_deduplicates_errors_skips_open_breaker_and_keeps_404(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    monkeypatch.setattr(plex, "base_url", None)

    r1 = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="job-1",
        media_type="movie",
        title="Dune",
        tmdb_id=438631,
        status="queued",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "queued"}]),
    )
    r2 = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="job-2",
        media_type="movie",
        title="Arrival",
        tmdb_id=329865,
        status="queued",
        episodes_json=json.dumps([{"episode_name": "Arrival", "state": "queued"}]),
    )
    db.add_all([r1, r2])
    db.commit()
    db.refresh(r1)
    db.refresh(r2)

    notified: list[tuple[str, str]] = []

    async def fake_notify(user_id, kind, title, scope, request_id, *, done=0, total=0):
        notified.append((title, kind))

    monkeypatch.setattr(push, "notify_subtitles", fake_notify)
    monkeypatch.setattr(push, "locale_of", lambda _: "en")

    calls = 0
    mode = {"state": "error"}

    async def fake_get_request(oid: str) -> dict:
        nonlocal calls
        calls += 1
        if mode["state"] == "error":
            raise OmnisubError("unreachable", "connection refused")
        if mode["state"] == "404":
            raise OmnisubError("http_404", "not found", status_code=404)
        return {"id": oid, "status": "translating", "episodes": []}

    monkeypatch.setattr(omnisub, "get_request", fake_get_request)

    with caplog.at_level(logging.DEBUG, logger="app.subtitles"):
        # First failing batch across 2 rows -> ONE WARNING, zero per-row INFO logs.
        await subtitles.refresh_many(db, [r1, r2])
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1
        assert [r for r in caplog.records if r.levelno == logging.INFO] == []

        # Second failing batch -> DEBUG only, no WARNING or INFO.
        caplog.clear()
        await subtitles.refresh_many(db, [r1, r2])
        assert [r for r in caplog.records if r.levelno >= logging.INFO] == []
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        # Open circuit breaker -> skips omnisub.get_request completely!
        calls_before_breaker = calls
        for _ in range(omnisub.breaker.threshold):
            omnisub.breaker.record_failure()
        assert omnisub.breaker.is_open is True
        caplog.clear()
        await subtitles.refresh_many(db, [r1, r2])
        assert calls == calls_before_breaker
        assert [r for r in caplog.records if r.levelno >= logging.INFO] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        # Breaker closes and Omnisub returns 404 -> marks rows failed, notifies, logs recovery.
        caplog.clear()
        omnisub.breaker.reset()
        mode["state"] = "404"
        await subtitles.refresh_many(db, [r1, r2])
        db.refresh(r1)
        db.refresh(r2)
        assert r1.status == "failed"
        assert r2.status == "failed"
        assert len(notified) == 2
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_subtitles_poll_loop_backs_off_and_resets_on_recovery_and_maintenance(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")
    monkeypatch.setattr(settings, "subtitle_poll_interval", 15)

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="job-loop",
        media_type="movie",
        title="Dune",
        tmdb_id=438631,
        status="queued",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "queued"}]),
    )
    db.add(row)
    db.commit()

    sleeps: list[float] = []
    # Sequence of tick behaviors: 6 outage ticks (to hit 300s cap), then recovery, then outage, then maintenance.
    plan = ["fail", "fail", "fail", "fail", "fail", "breaker", "ok", "fail", "maintenance"]

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) > len(plan):
            raise asyncio.CancelledError

    tick_idx = {"n": 0}

    async def fake_get_request(oid: str) -> dict:
        action = plan[tick_idx["n"] - 1]
        if action == "fail":
            raise OmnisubError("unreachable", "timeout")
        return {"id": oid, "status": "translating", "episodes": []}

    orig_poll_once = subtitles.poll_once

    async def scripted_poll_once() -> int:
        action = plan[tick_idx["n"]]
        tick_idx["n"] += 1
        if action == "breaker":
            for _ in range(omnisub.breaker.threshold):
                omnisub.breaker.record_failure()
        else:
            omnisub.breaker.reset()
        set_service_maintenance("omnisub", action == "maintenance")
        return await orig_poll_once()

    monkeypatch.setattr(subtitles.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(omnisub, "get_request", fake_get_request)
    monkeypatch.setattr(subtitles, "poll_once", scripted_poll_once)

    with pytest.raises(asyncio.CancelledError):
        await subtitles.poll_loop()

    # Sleep schedule:
    # before tick 1: 15 (base)
    # after fail 1..5: 30, 60, 120, 240, 300
    # after breaker (tick 6): 300 (capped)
    # after ok (tick 7): 15 (reset!)
    # after fail (tick 8): 30
    # after maintenance (tick 9): 15 (reset!)
    assert sleeps == [15.0, 30.0, 60.0, 120.0, 240.0, 300.0, 300.0, 15.0, 30.0, 15.0]


# ---------------------------------------------------------------------------
# 5. Availability index maintenance skips & ready_poll_loop backoff
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_build_availability_index_skips_maintenance_services_quietly(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    radarr_calls = 0
    sonarr_calls = 0

    async def fake_movies():
        nonlocal radarr_calls
        radarr_calls += 1
        raise AssertionError("Radarr must not be queried while in maintenance mode")

    async def fake_series():
        nonlocal sonarr_calls
        sonarr_calls += 1
        return [
            {
                "title": "Severance",
                "year": 2022,
                "tvdbId": 371980,
                "monitored": True,
                "statistics": {"episodeFileCount": 9, "totalEpisodeCount": 9},
            }
        ]

    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)

    with caplog.at_level(logging.WARNING, logger="app.media_requests"):
        # Radarr in maintenance, Sonarr healthy -> partial index, zero warnings.
        set_service_maintenance("radarr", True)
        idx = await media_requests.build_availability_index()
        assert radarr_calls == 0
        assert sonarr_calls == 1
        assert idx.has("Severance", media_type="show") is True
        assert caplog.records == []

        # Both in maintenance -> empty index, no ServiceMaintenanceError, zero warnings.
        set_service_maintenance("sonarr", True)
        idx_empty = await media_requests.build_availability_index()
        assert radarr_calls == 0
        assert sonarr_calls == 1
        assert len(idx_empty) == 0
        assert caplog.records == []


@pytest.mark.asyncio
async def test_check_ready_once_quiet_in_maintenance_and_ready_poll_loop_backs_off(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(settings, "push_ready_poll_interval", 60)

    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint="https://push.example/sub1",
            p256dh="p256",
            auth="auth",
        )
    )
    db.add(
        RequestAudit(
            user_id=viewer.id,
            title="Dune: Part Two",
            media_type="movie",
            result="submitted",
            detail="year=2024",
            created_at=utcnow() - timedelta(hours=1),
        )
    )
    db.commit()

    # Maintenance mode: check_ready_once stays completely quiet.
    set_service_maintenance("radarr", True)
    with caplog.at_level(logging.WARNING, logger="app.push"):
        assert await push.check_ready_once() == 0
        assert caplog.records == []

    # Now disable maintenance and simulate repeated failures -> backoff -> recovery.
    set_service_maintenance("radarr", False)

    sleeps: list[float] = []
    plan = ["fail", "fail", "fail", "fail", "fail", "breaker", "ok"]
    tick_idx = {"n": 0}

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        if len(sleeps) > len(plan):
            raise asyncio.CancelledError

    async def fake_movies():
        action = plan[tick_idx["n"] - 1]
        if action == "fail":
            raise RuntimeError("radarr unreachable")
        if action == "breaker":
            raise CircuitBreakerOpenError("radarr", retry_after=30)
        return []

    orig_check_ready_once = push.check_ready_once

    async def scripted_check_ready_once() -> int:
        tick_idx["n"] += 1
        media_requests.build_availability_index.cache_clear()
        return await orig_check_ready_once()

    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(push.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(push, "check_ready_once", scripted_check_ready_once)

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.push"):
        with pytest.raises(asyncio.CancelledError):
            await push.ready_poll_loop()

    # Sleep schedule:
    # before tick 1: 60 (base)
    # after fail 1..4: 120, 240, 480, 600 (capped at 10m)
    # after fail 5: 600
    # after breaker (tick 6): 600
    # after ok (tick 7): 60 (reset!)
    assert sleeps == [60.0, 120.0, 240.0, 480.0, 600.0, 600.0, 600.0, 60.0]

    # Exactly 1 WARNING for the entire outage (for both app.push and app.media_requests),
    # and 1 INFO recovery log each.
    push_warnings = [
        r for r in caplog.records if r.name == "app.push" and r.levelno == logging.WARNING
    ]
    media_warnings = [
        r for r in caplog.records if r.name == "app.media_requests" and r.levelno == logging.WARNING
    ]
    assert len(push_warnings) == 1
    assert len(media_warnings) == 1
    assert any(
        r.name == "app.push" and r.levelno == logging.INFO and "recovered" in r.message
        for r in caplog.records
    )
    assert any(
        r.name == "app.media_requests" and r.levelno == logging.INFO and "recovered" in r.message
        for r in caplog.records
    )


# ---------------------------------------------------------------------------
# 6. Degraded download telemetry, tag-lookup guards, and watchdog fan-out aborts
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_filtered_download_telemetry_logs_circuit_breaker_at_debug(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    async def raise_radarr_breaker():
        raise CircuitBreakerOpenError("radarr", retry_after=30)

    async def raise_sonarr_breaker():
        raise CircuitBreakerOpenError("sonarr", retry_after=30)

    async def raise_qb_breaker(*_args, **_kwargs):
        raise CircuitBreakerOpenError("qbittorrent", retry_after=30)

    monkeypatch.setattr(radarr, "get_queue", raise_radarr_breaker)
    monkeypatch.setattr(sonarr, "get_queue", raise_sonarr_breaker)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", raise_qb_breaker)

    admin_user = User(
        id=0,
        plex_uuid="watchdog-admin",
        plex_user_id="0",
        username="watchdog",
        role=Role.ADMIN,
    )

    with caplog.at_level(logging.DEBUG, logger="app.integrations.downloads"):
        telemetry = await get_filtered_download_telemetry(admin_user, include_tags=True)

    assert telemetry["available"] is False
    assert set(telemetry["degraded"].keys()) == {"radarr", "sonarr", "qbittorrent"}
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) >= 3

    # Also verify torrent-fetch CircuitBreakerOpenError logs at DEBUG while preserving degraded dict.
    async def healthy_radarr_queue():
        return [
            {
                "id": 1,
                "title": "Dune.2021.1080p",
                "downloadId": "abc123",
                "status": "downloading",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
            }
        ]

    async def empty_tags(_username: str):
        return set()

    async def healthy_transfer():
        return {"connection_status": "connected"}

    monkeypatch.setattr(radarr, "get_queue", healthy_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", empty_tags)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", healthy_transfer)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", raise_qb_breaker)

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.integrations.downloads"):
        telemetry2 = await get_filtered_download_telemetry(admin_user, include_tags=True)

    assert telemetry2["available"] is True
    assert "qbittorrent" in telemetry2["degraded"]
    assert "sonarr" in telemetry2["degraded"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_watchdog_stuck_downloads_preserves_user_dedup_on_tag_lookup_failure_and_skip(
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint=f"https://fcm.googleapis.com/fcm/send/viewer-{viewer.id}",
            p256dh="pub",
            auth="auth",
        )
    )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    stuck_movie = {
        "hash": "movie-hash-1",
        "title": "Arrival",
        "media_type": "movie",
        "stuck": True,
        "needs_owner": False,
        "stuck_reason": "stalled",
        "_tags": [7],
    }

    async def healthy_telemetry(_user, *, include_tags=False):
        return {"available": True, "downloads": [stuck_movie]}

    user_pushes: list[tuple[int, str, str]] = []

    async def fake_user_push(
        user_id: int, title: str, reason: str, locale: str | None = None
    ) -> int:
        user_pushes.append((user_id, title, reason))
        return 1

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", healthy_telemetry)
    monkeypatch.setattr(push, "notify_user_stuck_download", fake_user_push)

    state = watchdog.WatchdogState()
    existing_key = f"{viewer.id}:movie-hash-1:stalled"
    state.notified_user_stuck.add(existing_key)

    # 1. Tag lookup raises a runtime failure -> must NOT prune notified_user_stuck.
    async def fail_tags(_usernames):
        raise RuntimeError("radarr tags timeout")

    monkeypatch.setattr(radarr, "get_user_tag_ids_map", fail_tags)
    await watchdog._check_stuck_downloads_notifications(state)
    assert existing_key in state.notified_user_stuck
    assert user_pushes == []

    # 2. Tag lookup skipped because Radarr circuit breaker is open -> must NOT prune.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    await watchdog._check_stuck_downloads_notifications(state)
    assert existing_key in state.notified_user_stuck
    assert user_pushes == []

    # 3. Recovery: tag lookup succeeds -> zero duplicate user alerts because key was preserved.
    radarr.breaker.reset()

    async def ok_tags(_usernames):
        return {viewer.username.lower(): {7}}

    monkeypatch.setattr(radarr, "get_user_tag_ids_map", ok_tags)
    await watchdog._check_stuck_downloads_notifications(state)
    assert existing_key in state.notified_user_stuck
    assert user_pushes == []


@pytest.mark.asyncio
async def test_watchdog_leaving_soon_skips_unavailable_pulsarr_aborts_mid_pass_and_preserves_dedup(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(watchdog, "HOUSEKEEPING_CONCURRENCY", 1)

    users: list[User] = []
    for idx in range(1, 5):
        u = User(
            plex_uuid=f"uuid-ls-{idx}",
            plex_user_id=f"puid-ls-{idx}",
            username=f"lsuser{idx}",
            pulsarr_user_id=f"pulsarr-{idx}",
            role=Role.USER,
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)

    async def fake_leaving():
        return [{"title": "Interstellar", "media_server_id": "ms-interstellar", "days_left": 2}]

    monkeypatch.setattr(maintainerr, "get_leaving_soon", fake_leaving)

    push_calls: list[tuple[int, str, int]] = []

    async def fake_push(uid: int, title: str, days: int) -> int:
        push_calls.append((uid, title, days))
        return 1

    monkeypatch.setattr(push, "notify_user_leaving_soon", fake_push)

    # Pre-seed dedup keys for all 4 users.
    state = watchdog.WatchdogState()
    for u in users:
        state.notified_user_leaving.add(f"{u.id}:ms-interstellar")

    # 1. Upfront open circuit breaker on Pulsarr -> zero watchlist calls, all dedup keys preserved.
    for _ in range(pulsarr.breaker.threshold):
        pulsarr.breaker.record_failure()

    wl_calls: list[str] = []

    async def tracked_wl(puid: str):
        wl_calls.append(puid)
        return [{"title": "Interstellar"}]

    monkeypatch.setattr(pulsarr, "get_user_watchlist", tracked_wl)
    await watchdog._check_leaving_soon_notifications(state)
    assert wl_calls == []
    assert state.notified_user_leaving == {f"{u.id}:ms-interstellar" for u in users}

    # 2. Mid-pass abort: user 1 succeeds (with empty watchlist -> pruned), user 2 raises
    #    CircuitBreakerOpenError -> users 3 and 4 are skipped and users 2, 3, 4 keep dedup keys.
    pulsarr.breaker.reset()

    async def abort_on_second(puid: str):
        wl_calls.append(puid)
        if puid == "pulsarr-1":
            return []
        if puid == "pulsarr-2":
            raise CircuitBreakerOpenError("pulsarr", retry_after=30)
        return [{"title": "Interstellar"}]

    monkeypatch.setattr(pulsarr, "get_user_watchlist", abort_on_second)
    await watchdog._check_leaving_soon_notifications(state)
    assert wl_calls == ["pulsarr-1", "pulsarr-2"]
    assert f"{users[0].id}:ms-interstellar" not in state.notified_user_leaving
    for u in users[1:]:
        assert f"{u.id}:ms-interstellar" in state.notified_user_leaving

    # 3. Single-user non-abort error on user 2 preserves user 2's dedup key without aborting others.
    wl_calls.clear()

    async def error_on_second(puid: str):
        wl_calls.append(puid)
        if puid == "pulsarr-2":
            raise RuntimeError("transient 500")
        return [{"title": "Interstellar"}]

    monkeypatch.setattr(pulsarr, "get_user_watchlist", error_on_second)
    await watchdog._check_leaving_soon_notifications(state)
    assert wl_calls == ["pulsarr-1", "pulsarr-2", "pulsarr-3", "pulsarr-4"]
    assert f"{users[1].id}:ms-interstellar" in state.notified_user_leaving


@pytest.mark.asyncio
async def test_watchdog_quality_coach_skips_unavailable_tautulli_and_aborts_mid_pass(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")
    monkeypatch.setattr(watchdog, "HOUSEKEEPING_CONCURRENCY", 1)

    now = datetime(2026, 12, 1, 12, 0, 0, tzinfo=UTC)
    recent_ts = int((now - timedelta(days=1)).timestamp())

    users: list[User] = []
    for idx in range(1, 5):
        u = User(
            plex_uuid=f"uuid-qc-{idx}",
            plex_user_id=f"puid-qc-{idx}",
            username=f"qcuser{idx}",
            tautulli_user_id=f"tau-{idx}",
            role=Role.USER,
        )
        db.add(u)
        users.append(u)
    db.commit()
    for u in users:
        db.refresh(u)
        db.add(
            PushSubscription(
                user_id=u.id,
                endpoint=f"https://push.example/qc-{u.id}",
                p256dh="B" * 80,
                auth="A" * 20,
            )
        )
    db.commit()

    history_calls: list[str] = []

    async def fake_history(tid: str, length: int = 20):
        history_calls.append(tid)
        if tid == "tau-2":
            raise CircuitBreakerOpenError("tautulli", retry_after=30)
        return [
            {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
            {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
            {"started": recent_ts, "quality_profile": "2 Mbps 720p", "video_decision": "transcode"},
        ]

    sent_users: list[int] = []

    async def fake_coach_push(uid: int, reason: str = "cap") -> int:
        sent_users.append(uid)
        return 1

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(push, "notify_user_quality_coach", fake_coach_push)

    # 1. Upfront open breaker on Tautulli -> returns 0 immediately with zero history calls.
    for _ in range(tautulli.breaker.threshold):
        tautulli.breaker.record_failure()
    assert await watchdog.check_quality_coach_once(now_utc=now) == 0
    assert history_calls == []
    assert sent_users == []

    # 2. Mid-pass abort: user 1 succeeds and gets notified, user 2 trips breaker, users 3 & 4 skipped.
    tautulli.breaker.reset()
    sent_count = await watchdog.check_quality_coach_once(now_utc=now)
    assert sent_count == 1
    assert history_calls == ["tau-1", "tau-2"]
    assert sent_users == [users[0].id]

