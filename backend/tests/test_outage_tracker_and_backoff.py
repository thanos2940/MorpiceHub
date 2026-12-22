"""Unit tests for shared OutageTracker, AdaptiveBackoff, and poller/probe integration."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import timedelta

import httpx
import pytest
import respx
from sqlmodel import Session

from app import media_requests, push, subtitles, watchdog
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.models import PushSubscription, RequestAudit, SubtitleRequest, User, utcnow
from app.resilience import AdaptiveBackoff, OutageTracker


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

    mode = {"action": "breaker"}

    async def fake_telemetry(_user, *, include_tags=False):
        if mode["action"] == "breaker":
            raise CircuitBreakerOpenError("radarr", retry_after=30)
        if mode["action"] == "maint":
            raise ServiceMaintenanceError("radarr")
        if mode["action"] == "error":
            raise RuntimeError("radarr offline")
        return {"downloads": []}

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "circuit breaker open" in r.message for r in caplog.records)

        caplog.clear()
        mode["action"] = "maint"
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG and "maintenance" in r.message for r in caplog.records)

        caplog.clear()
        mode["action"] = "error"
        await watchdog._check_stuck_downloads_notifications(state)
        assert len([r for r in caplog.records if r.levelno == logging.WARNING]) == 1

        caplog.clear()
        await watchdog._check_stuck_downloads_notifications(state)
        assert [r for r in caplog.records if r.levelno == logging.WARNING] == []
        assert any(r.levelno == logging.DEBUG for r in caplog.records)

        caplog.clear()
        mode["action"] = "ok"
        await watchdog._check_stuck_downloads_notifications(state)
        assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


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
