"""Unit tests for ServiceClient availability guards, run_bounded_batch, and migrated batch callers."""

from __future__ import annotations

import asyncio
import logging
from typing import Any
from unittest.mock import AsyncMock

import pytest
from sqlmodel import Session

from app import subtitles, watchdog
from app.integrations import arr as arr_mod
from app.integrations import base as base_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    reset_maintenance_state_cache,
    set_service_maintenance,
)
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.models import PushSubscription, Role, SubtitleRequest, User
from app.resilience import OutageTracker, run_bounded_batch


def _warnings_and_above(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


# ---------------------------------------------------------------------------
# 1. ServiceClient.unavailable_reason() and is_available()
# ---------------------------------------------------------------------------


def test_service_client_availability_checks_order_and_short_circuits_unconfigured(
    monkeypatch: pytest.MonkeyPatch,
):
    client = ServiceClient(base_url=None)
    client.name = "radarr"

    # Unconfigured client must short-circuit before touching maintenance DB state.
    reset_maintenance_state_cache()
    db_called = False

    def fail_if_called(_service: str) -> bool:
        nonlocal db_called
        db_called = True
        return False

    monkeypatch.setattr(base_mod, "is_service_in_maintenance", fail_if_called)
    assert client.unavailable_reason() == "not_configured"
    assert client.is_available() is False
    assert db_called is False


def test_service_client_availability_maintenance_and_open_breaker():
    client = ServiceClient(base_url="http://radarr.test:7878")
    client.name = "radarr"

    assert client.unavailable_reason() is None
    assert client.is_available() is True

    # Open breaker -> circuit_breaker_open
    for _ in range(client.breaker.threshold):
        client.breaker.record_failure()
    assert client.unavailable_reason() == "circuit_breaker_open"
    assert client.is_available() is False

    # Maintenance takes precedence over open breaker
    set_service_maintenance("radarr", True)
    assert client.unavailable_reason() == "maintenance"
    assert client.is_available() is False

    # Clearing both restores availability
    set_service_maintenance("radarr", False)
    client.breaker.reset()
    assert client.unavailable_reason() is None
    assert client.is_available() is True


# ---------------------------------------------------------------------------
# 2. run_bounded_batch()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_bounded_batch_bounds_concurrency_and_preserves_partial_errors():
    in_flight = 0
    max_in_flight = 0

    async def worker(item: int) -> int:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(0.02)
            if item == 3:
                raise IntegrationError("radarr", "HTTP 404: not found", status_code=404)
            return item * 10
        finally:
            in_flight -= 1

    outcome = await run_bounded_batch([1, 2, 3, 4, 5, 6], worker, concurrency=2)
    assert max_in_flight <= 2
    assert outcome.aborted is False
    assert outcome.has_errors is True
    assert outcome.clean is False
    assert outcome.values == [10, 20, 40, 50, 60]
    assert len(outcome.errors) == 1
    assert outcome.errors[0].item == 3
    assert isinstance(outcome.errors[0].error, IntegrationError)
    assert outcome.skipped_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "abort_exc",
    [
        ServiceMaintenanceError("radarr"),
        CircuitBreakerOpenError("radarr", retry_after=30),
    ],
)
async def test_run_bounded_batch_aborts_pending_items_on_unavailability(abort_exc: Exception):
    started: list[int] = []

    async def worker(item: int) -> int:
        started.append(item)
        if item == 2:
            raise abort_exc
        await asyncio.sleep(0.01)
        return item

    # Concurrency=1 makes execution deterministic: item 1 succeeds, item 2 aborts, 3..8 never run.
    outcome = await run_bounded_batch(list(range(1, 9)), worker, concurrency=1)
    assert started == [1, 2]
    assert outcome.aborted is True
    assert outcome.aborted_by is abort_exc
    assert outcome.values == [1]
    assert outcome.errors == []
    assert outcome.skipped_count == 7


@pytest.mark.asyncio
async def test_run_bounded_batch_propagates_cancelled_error():
    async def worker(_item: int) -> int:
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await run_bounded_batch([1, 2], worker, concurrency=2)


# ---------------------------------------------------------------------------
# 3. ArrClient.ensure_library_searchable_tags + watchdog.ensure_arr_searchable_tags_once
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "abort_exc",
    [
        ServiceMaintenanceError("radarr"),
        CircuitBreakerOpenError("radarr", retry_after=25),
    ],
)
async def test_arr_tag_sync_mid_batch_abort_stops_remaining_items_and_prevents_false_recovery(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    abort_exc: Exception,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(arr_mod, "ARR_TAG_SYNC_CONCURRENCY", 1)

    items = [
        {"id": i, "title": f"Movie {i}", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []}
        for i in range(1, 7)
    ]
    attempted: list[int] = []

    async def fake_tags():
        return {"anime": 1, "non-anime": 2}

    async def fake_library():
        return items

    async def fake_put(path: str, json: dict[str, Any]):
        movie_id = int(path.rsplit("/", 1)[-1])
        attempted.append(movie_id)
        if movie_id == 2:
            raise abort_exc
        return json

    monkeypatch.setattr(radarr, "get_category_tag_ids", fake_tags)
    monkeypatch.setattr(radarr, "get_library_items", fake_library)
    monkeypatch.setattr(radarr, "put", fake_put)

    state = watchdog.WatchdogState()
    # Pre-seed outage state to verify mid-batch abort NEVER logs a false recovery.
    state.outages._in_outage.add("arr_searchable_tags:radarr")

    with caplog.at_level(logging.DEBUG, logger="app"):
        counts = await watchdog.ensure_arr_searchable_tags_once(state)

    assert counts == {"radarr": 0, "sonarr": 0}
    assert attempted == [1, 2]
    assert state.outages.is_in_outage("arr_searchable_tags:radarr") is True
    assert _warnings_and_above(caplog.records) == []
    assert not any("recovered" in r.message for r in caplog.records)
    debug_skips = [
        r for r in caplog.records
        if r.name == "app.watchdog" and r.levelno == logging.DEBUG and "Searchable tag sync skipped" in r.message
    ]
    assert len(debug_skips) == 1


@pytest.mark.asyncio
async def test_arr_tag_sync_upfront_open_breaker_skips_api_calls(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()

    tag_mock = AsyncMock(side_effect=AssertionError("should not fetch tags when breaker is open"))
    monkeypatch.setattr(radarr, "get_category_tag_ids", tag_mock)

    state = watchdog.WatchdogState()
    state.outages._in_outage.add("arr_searchable_tags:radarr")

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app"):
        counts = await watchdog.ensure_arr_searchable_tags_once(state)

    assert counts == {"radarr": 0, "sonarr": 0}
    assert tag_mock.call_count == 0
    assert state.outages.is_in_outage("arr_searchable_tags:radarr") is True
    assert _warnings_and_above(caplog.records) == []


@pytest.mark.asyncio
async def test_arr_tag_sync_partial_error_does_not_record_false_recovery_until_clean_pass(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", None)

    fail_item_2 = {"enabled": True}

    async def fake_tags():
        return {"anime": 1, "non-anime": 2}

    async def fake_library():
        return [
            {"id": 1, "title": "Movie 1", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []},
            {"id": 2, "title": "Movie 2", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []},
        ]

    async def fake_put(path: str, json: dict[str, Any]):
        if path.endswith("/2") and fail_item_2["enabled"]:
            raise IntegrationError("radarr", "HTTP 404: missing", status_code=404)
        return json

    monkeypatch.setattr(radarr, "get_category_tag_ids", fake_tags)
    monkeypatch.setattr(radarr, "get_library_items", fake_library)
    monkeypatch.setattr(radarr, "put", fake_put)

    state = watchdog.WatchdogState()
    state.outages._in_outage.add("arr_searchable_tags:radarr")

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        counts = await watchdog.ensure_arr_searchable_tags_once(state)

    assert counts == {"radarr": 1, "sonarr": 0}
    assert state.outages.is_in_outage("arr_searchable_tags:radarr") is True
    assert not any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)

    # Once clean, recovery is recorded.
    caplog.clear()
    fail_item_2["enabled"] = False
    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        counts_ok = await watchdog.ensure_arr_searchable_tags_once(state)

    assert counts_ok == {"radarr": 2, "sonarr": 0}
    assert state.outages.is_in_outage("arr_searchable_tags:radarr") is False
    assert any(r.levelno == logging.INFO and "recovered" in r.message for r in caplog.records)


# ---------------------------------------------------------------------------
# 4. subtitles._refresh_plex_many() and shift_timing()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["maintenance", "breaker"])
async def test_refresh_plex_many_and_shift_timing_upfront_unavailable_skip(
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    mode: str,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8000")

    if mode == "maintenance":
        set_service_maintenance("plex", True)
    else:
        for _ in range(plex.breaker.threshold):
            plex.breaker.record_failure()

    search_mock = AsyncMock(side_effect=AssertionError("plex.search should not be called"))
    refresh_mock = AsyncMock(side_effect=AssertionError("plex.refresh_item should not be called"))
    monkeypatch.setattr(plex, "search", search_mock)
    monkeypatch.setattr(plex, "refresh_item", refresh_mock)
    monkeypatch.setattr(omnisub, "shift", AsyncMock(return_value={"ok": True}))

    row = SubtitleRequest(
        id=1,
        user_id=viewer.id or 1,
        omnisub_id="job-1",
        media_type="movie",
        title="Dune",
        plex_rating_key="rk-1",
        status="done",
    )

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.subtitles"):
        await subtitles._refresh_plex_many(None, [(row, [])])
        assert _warnings_and_above(caplog.records) == []
        assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) == 1

        caplog.clear()
        res = await subtitles.shift_timing({"title": "Dune", "media_type": "movie"}, None, None, 250)
        assert res == {"ok": True}
        assert _warnings_and_above(caplog.records) == []
        assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) == 1

    assert search_mock.call_count == 0
    assert refresh_mock.call_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "abort_exc",
    [
        ServiceMaintenanceError("plex"),
        CircuitBreakerOpenError("plex", retry_after=20),
    ],
)
async def test_refresh_plex_many_mid_batch_abort_skips_remaining_and_logs_debug_only(
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    abort_exc: Exception,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(subtitles, "_PLEX_REFRESH_CONCURRENCY", 1)

    rows = [
        (
            SubtitleRequest(
                id=i,
                user_id=viewer.id or 1,
                omnisub_id=f"job-{i}",
                media_type="movie",
                title=f"Movie {i}",
                plex_rating_key=f"rk-{i}",
                status="done",
            ),
            [],
        )
        for i in range(1, 6)
    ]

    refreshed: list[str] = []

    async def fake_refresh(key: str) -> None:
        refreshed.append(key)
        if key == "rk-2":
            raise abort_exc

    monkeypatch.setattr(plex, "refresh_item", fake_refresh)

    with caplog.at_level(logging.DEBUG, logger="app.subtitles"):
        await subtitles._refresh_plex_many(None, rows)

    assert refreshed == ["rk-1", "rk-2"]
    assert _warnings_and_above(caplog.records) == []
    debug_records = [r for r in caplog.records if r.levelno == logging.DEBUG]
    assert len(debug_records) == 1


@pytest.mark.asyncio
async def test_refresh_plex_many_partial_non_breaker_error_still_refreshes_other_items(
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    rows = [
        (
            SubtitleRequest(
                id=i,
                user_id=viewer.id or 1,
                omnisub_id=f"job-{i}",
                media_type="movie",
                title=f"Movie {i}",
                plex_rating_key=f"rk-{i}",
                status="done",
            ),
            [],
        )
        for i in range(1, 4)
    ]

    refreshed: list[str] = []

    async def fake_refresh(key: str) -> None:
        if key == "rk-2":
            raise IntegrationError("plex", "HTTP 404: item missing", status_code=404)
        refreshed.append(key)

    monkeypatch.setattr(plex, "refresh_item", fake_refresh)

    with caplog.at_level(logging.DEBUG, logger="app.subtitles"):
        await subtitles._refresh_plex_many(None, rows)

    assert sorted(refreshed) == ["rk-1", "rk-3"]
    warnings = _warnings_and_above(caplog.records)
    assert len(warnings) == 1
    assert "rk-2" in warnings[0].getMessage()


# ---------------------------------------------------------------------------
# 5. watchdog._check_stuck_downloads_notifications() tag lookup handling
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_watchdog_stuck_downloads_tag_lookups_debug_breaker_and_track_outages(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    regular_user = User(
        plex_uuid="stuck-user-uuid",
        plex_user_id="stuck-user-1",
        username="nikos",
        role=Role.USER,
    )
    db.add(regular_user)
    db.commit()
    db.refresh(regular_user)
    db.add(
        PushSubscription(
            user_id=regular_user.id,
            endpoint="https://fcm.googleapis.com/fcm/send/stuck-user-1",
            p256dh="pub",
            auth="auth",
        )
    )
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    async def fake_telemetry(_user: Any, *, include_tags: bool = False) -> dict[str, Any]:
        return {
            "downloads": [
                {
                    "hash": "h-movie",
                    "title": "Dune",
                    "media_type": "movie",
                    "stuck": True,
                    "stuck_reason": "stalled",
                    "needs_owner": False,
                    "_tags": [10],
                },
                {
                    "hash": "h-show",
                    "title": "Dark",
                    "media_type": "show",
                    "stuck": True,
                    "stuck_reason": "stalled",
                    "needs_owner": False,
                    "_tags": [20],
                },
            ]
        }

    mode = {"radarr": "breaker", "sonarr": "breaker"}

    async def fake_radarr_tags(_usernames: list[str]) -> dict[str, set[int]]:
        if mode["radarr"] == "breaker":
            raise CircuitBreakerOpenError("radarr", retry_after=15)
        if mode["radarr"] == "error":
            raise RuntimeError("radarr timeout")
        return {"nikos": {10}}

    async def fake_sonarr_tags(_usernames: list[str]) -> dict[str, set[int]]:
        if mode["sonarr"] == "breaker":
            raise CircuitBreakerOpenError("sonarr", retry_after=15)
        if mode["sonarr"] == "error":
            raise RuntimeError("sonarr timeout")
        return {"nikos": {20}}

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    monkeypatch.setattr(radarr, "get_user_tag_ids_map", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_user_tag_ids_map", fake_sonarr_tags)
    monkeypatch.setattr(watchdog, "user_can_see_media_download", AsyncMock(return_value=False))

    state = watchdog.WatchdogState()

    with caplog.at_level(logging.DEBUG, logger="app.watchdog"):
        # 1. Open breaker -> DEBUG only, zero WARNINGs.
        await watchdog._check_stuck_downloads_notifications(state)
        assert _warnings_and_above(caplog.records) == []
        assert any(r.levelno == logging.DEBUG and "Radarr tag lookup skipped (circuit breaker open)" in r.message for r in caplog.records)
        assert any(r.levelno == logging.DEBUG and "Sonarr tag lookup skipped (circuit breaker open)" in r.message for r in caplog.records)

        # 2. Repeated non-breaker failures -> 1 WARNING each via state.outages, then DEBUG.
        caplog.clear()
        mode["radarr"] = "error"
        mode["sonarr"] = "error"
        await watchdog._check_stuck_downloads_notifications(state)
        assert len(_warnings_and_above(caplog.records)) == 2

        caplog.clear()
        await watchdog._check_stuck_downloads_notifications(state)
        assert _warnings_and_above(caplog.records) == []
        assert any(r.levelno == logging.DEBUG and "still failing" in r.message for r in caplog.records)

        # 3. Recovery -> 1 INFO each.
        caplog.clear()
        mode["radarr"] = "ok"
        mode["sonarr"] = "ok"
        await watchdog._check_stuck_downloads_notifications(state)
        recovered_logs = [r for r in caplog.records if r.levelno == logging.INFO and "recovered" in r.message]
        assert len(recovered_logs) == 2


# ---------------------------------------------------------------------------
# 6. watchdog._probe_services() skips _LOCAL_HTTP_SERVICES in maintenance
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_probe_services_skips_local_http_services_in_maintenance(
    monkeypatch: pytest.MonkeyPatch,
):
    for client in (
        watchdog.plex,
        watchdog.tautulli,
        watchdog.radarr,
        watchdog.sonarr,
        watchdog.pulsarr,
        watchdog.qbittorrent,
        watchdog.omnisub,
        watchdog.maintainerr,
    ):
        monkeypatch.setattr(client, "base_url", None)

    monkeypatch.setattr(
        watchdog,
        "get_local_http_services",
        lambda: (
            ("bazarr", "http://127.0.0.1:6767/bazarr/"),
            ("prowlarr", "http://127.0.0.1:9696/ping"),
        ),
    )

    probed_urls: list[str] = []

    async def fake_ping_http(url: str) -> bool:
        probed_urls.append(url)
        return True

    monkeypatch.setattr(watchdog, "_ping_http", fake_ping_http)
    set_service_maintenance("bazarr", True)

    result = await watchdog._probe_services()
    assert "bazarr" not in result
    assert result == {"prowlarr": True}
    assert probed_urls == ["http://127.0.0.1:9696/ping"]


# ---------------------------------------------------------------------------
# 7. pulsarr.get_bulk_quota_status() fallback abort & error handling
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "abort_exc",
    [
        ServiceMaintenanceError("pulsarr"),
        CircuitBreakerOpenError("pulsarr", retry_after=30),
    ],
)
async def test_pulsarr_quota_fallback_aborts_on_unavailability_and_reraises_when_empty(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    abort_exc: Exception,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr("app.integrations.pulsarr._BULK_FALLBACK_CONCURRENCY", 1)

    async def missing_bulk(_path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("pulsarr", "HTTP 404: not found", status_code=404)

    attempted: list[str] = []

    async def failing_user(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        attempted.append(uid)
        raise abort_exc

    monkeypatch.setattr(pulsarr, "post", missing_bulk)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", failing_user)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        with pytest.raises(type(abort_exc)):
            await pulsarr.get_bulk_quota_status(["1", "2", "3", "4"])

    assert attempted == ["1"]
    assert _warnings_and_above(caplog.records) == []
    assert any(r.levelno == logging.DEBUG and "aborted" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_pulsarr_quota_fallback_raises_and_does_not_cache_on_mid_batch_abort(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr("app.integrations.pulsarr._BULK_FALLBACK_CONCURRENCY", 1)

    async def missing_bulk(_path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("pulsarr", "HTTP 404: not found", status_code=404)

    attempted: list[str] = []
    fail_on_second = True

    async def partial_user(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        attempted.append(uid)
        if fail_on_second and uid == "2":
            raise CircuitBreakerOpenError("pulsarr", retry_after=25)
        return {"movie": {"used": 1, "limit": 5}, "any_exceeded": False}

    monkeypatch.setattr(pulsarr, "post", missing_bulk)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", partial_user)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        with pytest.raises(CircuitBreakerOpenError):
            await pulsarr.get_bulk_quota_status(["1", "2", "3", "4"])

    assert attempted == ["1", "2"]
    assert not pulsarr._get_bulk_quota_status_cached.cache_has(pulsarr, ("1", "2", "3", "4"))
    assert _warnings_and_above(caplog.records) == []
    assert any(r.levelno == logging.DEBUG and "aborted" in r.message for r in caplog.records)

    # Subsequent call after recovery retries and returns the full map (no cached truncation).
    fail_on_second = False
    recovered = await pulsarr.get_bulk_quota_status(["1", "2", "3", "4"])
    assert set(recovered.keys()) == {"1", "2", "3", "4"}


def test_outage_tracker_exported_alongside_batch_helper():
    # Sanity check that existing OutageTracker semantics remain intact.
    tracker = OutageTracker()
    assert tracker.is_in_outage("k") is False
