"""Tests for bounded Plex warmup with shared deadline, abort propagation, and OutageTracker."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

import pytest
from sqlmodel import Session

from app import media_requests, push
from app.agent import handlers
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    _request_deadline_var,
    set_service_maintenance,
)
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.models import PushSubscription, ReadyWatch, RequestAudit, Role, User
from app.routers import requests as requests_router


def _make_user(db: Session, *, username: str = "warmup_user") -> User:
    user = User(
        plex_uuid=f"uuid-{username}",
        plex_user_id=f"uid-{username}",
        username=username,
        role=Role.USER,
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


# ---------------------------------------------------------------------------
# 1. warm_plex_lookups unit tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_warm_plex_lookups_enforces_title_cap_and_scoped_deadline(monkeypatch):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    seen_titles: list[str] = []
    observed_deadlines: list[float | None] = []

    async def fake_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        seen_titles.append(title)
        observed_deadlines.append(_request_deadline_var.get())
        return [{"title": title, "year": 2024, "media_type": "movie", "rating_key": f"rk-{title}"}]

    monkeypatch.setattr(plex, "search", fake_search)

    titles = [f"Capped Title {i:02d}" for i in range(12)]
    outcome = await media_requests.warm_plex_lookups(
        titles,
        concurrency=3,
        max_titles=5,
        deadline_seconds=2.0,
    )

    assert len(seen_titles) == 5
    assert outcome.warmed_titles == frozenset(titles[:5])
    assert outcome.skipped_titles == frozenset(titles[5:])
    assert outcome.failed_titles == frozenset()
    assert outcome.aborted is False
    assert outcome.deadline_exceeded is False
    assert all(d is not None for d in observed_deadlines)
    assert outcome.should_skip(titles[0]) is False
    assert outcome.should_skip(titles[5]) is True


@pytest.mark.asyncio
async def test_warm_plex_lookups_deadline_expiry_stops_pending_items(monkeypatch):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    calls: list[str] = []

    async def slow_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        calls.append(title)
        if title in {"Fast 0", "Fast 1"}:
            return [{"title": title, "year": 2024, "media_type": "movie", "rating_key": "rk"}]
        await asyncio.sleep(2.0)
        return []

    monkeypatch.setattr(plex, "search", slow_search)

    titles = ["Fast 0", "Fast 1"] + [f"Slow {i}" for i in range(10)]
    started = time.monotonic()
    outcome = await media_requests.warm_plex_lookups(
        titles,
        concurrency=2,
        max_titles=20,
        deadline_seconds=0.15,
    )
    elapsed = time.monotonic() - started

    assert elapsed < 1.0
    assert outcome.deadline_exceeded is True
    assert outcome.aborted is False
    assert outcome.warmed_titles == frozenset({"Fast 0", "Fast 1"})
    # Only the first slow wave (2 items) could start before the deadline expired.
    assert len(calls) <= 4
    for title in titles[2:]:
        assert outcome.should_skip(title) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [401, 403])
async def test_warm_plex_lookups_aborts_immediately_on_plex_auth_errors(
    monkeypatch, status_code: int
):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    calls: list[str] = []

    async def auth_fail_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        calls.append(title)
        raise IntegrationError("plex", f"HTTP {status_code}: Unauthorized", status_code=status_code)

    monkeypatch.setattr(plex, "search", auth_fail_search)

    titles = [f"Auth Movie {i:02d}" for i in range(15)]
    outcome = await media_requests.warm_plex_lookups(
        titles,
        concurrency=1,
        max_titles=20,
        deadline_seconds=3.0,
    )

    assert len(calls) == 1
    assert outcome.aborted is True
    assert outcome.unavailable is True
    assert outcome.maintenance is False
    assert isinstance(outcome.aborted_by, IntegrationError)
    assert outcome.aborted_by.status_code == status_code
    assert outcome.should_skip_all is True
    assert all(outcome.should_skip(t) for t in titles)


@pytest.mark.asyncio
async def test_warm_plex_lookups_aborts_on_circuit_breaker_and_maintenance(monkeypatch):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    calls: list[str] = []

    async def breaker_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        calls.append(title)
        raise CircuitBreakerOpenError("plex", 30)

    monkeypatch.setattr(plex, "search", breaker_search)

    outcome = await media_requests.warm_plex_lookups(
        ["Movie A", "Movie B", "Movie C"],
        concurrency=1,
    )
    assert len(calls) == 1
    assert outcome.aborted is True
    assert outcome.unavailable is True
    assert outcome.maintenance is False
    assert isinstance(outcome.aborted_by, CircuitBreakerOpenError)

    # Maintenance mode short-circuits before issuing any plex.search calls.
    calls.clear()
    set_service_maintenance("plex", True)
    try:
        maint_outcome = await media_requests.warm_plex_lookups(["Movie A", "Movie B"])
    finally:
        set_service_maintenance("plex", False)

    assert calls == []
    assert maint_outcome.maintenance is True
    assert maint_outcome.aborted is True
    assert maint_outcome.unavailable is True
    assert isinstance(maint_outcome.aborted_by, ServiceMaintenanceError)


@pytest.mark.asyncio
async def test_warm_plex_lookups_does_not_abort_batch_on_non_auth_4xx(monkeypatch):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))

    calls: list[str] = []

    async def mixed_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        calls.append(title)
        if title == "Missing Title":
            raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)
        return [{"title": title, "year": 2024, "media_type": "movie", "rating_key": "rk"}]

    monkeypatch.setattr(plex, "search", mixed_search)

    outcome = await media_requests.warm_plex_lookups(
        ["Missing Title", "Good Title 1", "Good Title 2"],
        concurrency=1,
    )
    assert len(calls) == 3
    assert outcome.aborted is False
    assert outcome.unavailable is False
    assert outcome.failed_titles == frozenset({"Missing Title"})
    assert outcome.warmed_titles == frozenset({"Good Title 1", "Good Title 2"})
    assert outcome.should_skip("Missing Title") is True
    assert outcome.should_skip("Good Title 1") is False


# ---------------------------------------------------------------------------
# 2. _plex_has_title OutageTracker logging tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_plex_has_title_logs_single_warning_on_outage_and_single_info_on_recovery(
    monkeypatch, caplog
):
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    media_requests._availability_outages.clear()

    fail = True

    async def flaky_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        if fail:
            raise IntegrationError("plex", "HTTP 401: Unauthorized", status_code=401)
        return [{"title": title, "year": 2024, "media_type": "movie", "rating_key": "rk-1"}]

    monkeypatch.setattr(plex, "search", flaky_search)

    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        for i in range(5):
            assert await media_requests._plex_has_title(f"Outage Film {i}", 2024, "movie") is False

        fail = False
        assert await media_requests._plex_has_title("Recovered Film 1", 2024, "movie") is True
        assert await media_requests._plex_has_title("Recovered Film 2", 2024, "movie") is True

    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    infos = [r for r in caplog.records if r.levelno == logging.INFO]
    debugs = [r for r in caplog.records if r.levelno == logging.DEBUG]

    assert len(warnings) == 1
    assert len(infos) == 1
    assert len(debugs) >= 4


# ---------------------------------------------------------------------------
# 3. get_my_requests both warmup passes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [401, 403])
async def test_get_my_requests_plex_auth_error_aborts_warmup_skips_retries_and_marks_degraded(
    db: Session, monkeypatch, caplog, status_code: int
):
    user = _make_user(db, username=f"auth_{status_code}")

    # 4 submitted (unindexed -> Pass 1) + 4 completed in Radarr (Pass 2 deep links)
    movies_in_radarr = []
    for i in range(4):
        db.add(
            RequestAudit(
                user_id=user.id,
                media_type="movie",
                title=f"Pending Unindexed {i}",
                external_id=f"rk-pend-{status_code}-{i}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
            )
        )
        comp_title = f"Completed Indexed {i}"
        db.add(
            RequestAudit(
                user_id=user.id,
                media_type="movie",
                title=comp_title,
                external_id=f"rk-comp-{status_code}-{i}",
                backend="pulsarr",
                result="completed",
                detail=json.dumps({"year": 2024}),
            )
        )
        movies_in_radarr.append(
            {
                "id": 5000 + i,
                "title": comp_title,
                "year": 2024,
                "tmdbId": 90000 + i,
                "hasFile": True,
                "monitored": True,
            }
        )
    db.commit()

    search_calls: list[str] = []

    async def auth_fail_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        search_calls.append(title)
        raise IntegrationError("plex", f"HTTP {status_code}: Unauthorized", status_code=status_code)

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_radarr_movies():
        return movies_in_radarr

    async def fake_radarr_queue():
        return []

    async def fake_radarr_tags(_username: str):
        return set()

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-auth-test")
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex, "search", auth_fail_search)

    # Use concurrency=1 via monkeypatch so the first failure deterministically aborts all others.
    orig_warm = media_requests.warm_plex_lookups

    async def warm_serial(titles, **kwargs):
        kwargs["concurrency"] = 1
        return await orig_warm(titles, **kwargs)

    monkeypatch.setattr(requests_router, "warm_plex_lookups", warm_serial)

    with caplog.at_level(logging.WARNING, logger="app.media_requests"):
        payload = await requests_router.get_my_requests(limit=50, offset=0, user=user)

    # First 401/403 aborted Pass 1; zero inline _plex_has_title retries and zero Pass 2 retries.
    assert len(search_calls) == 1
    assert "plex" in payload["degraded"]
    assert all(item["plex_url"] is None for item in payload["requests"])
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1


@pytest.mark.asyncio
async def test_get_my_requests_slow_plex_50_uncached_titles_stays_well_under_15s(
    db: Session, monkeypatch
):
    user = _make_user(db, username="slow_plex_user")

    for i in range(50):
        db.add(
            RequestAudit(
                user_id=user.id,
                media_type="movie",
                title=f"Slow Plex Film {i:02d}",
                external_id=f"rk-slow-{i}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
            )
        )
    db.commit()

    search_calls: list[str] = []

    async def slow_plex_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        search_calls.append(title)
        if title in {"Slow Plex Film 49", "Slow Plex Film 48"}:
            return [
                {
                    "title": title,
                    "year": 2024,
                    "media_type": "movie",
                    "rating_key": f"rk-{title}",
                }
            ]
        await asyncio.sleep(4.0)
        return []

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fail_radarr(*_args, **_kwargs):
        raise IntegrationError("radarr", "Radarr unavailable")

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-slow-test")
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fail_radarr)
    monkeypatch.setattr(radarr, "get_queue", fail_radarr)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fail_radarr)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex, "search", slow_plex_search)
    # Keep test runtime fast while preserving the exact bounded deadline codepath.
    monkeypatch.setattr(requests_router, "_REQUESTS_AVAILABILITY_WARMUP_DEADLINE_SECONDS", 0.25)
    monkeypatch.setattr(requests_router, "_REQUESTS_DEEPLINK_WARMUP_DEADLINE_SECONDS", 0.25)

    started = time.monotonic()
    payload = await requests_router.get_my_requests(limit=50, offset=0, user=user)
    elapsed = time.monotonic() - started

    assert elapsed < 2.0
    assert len(payload["requests"]) == 50
    assert payload["degraded"].get("plex")
    # Partial results preserved for the fast titles, and slow/skipped titles were not retried inline.
    by_title = {r["title"]: r for r in payload["requests"]}
    assert by_title["Slow Plex Film 49"]["status"] == "completed"
    assert by_title["Slow Plex Film 48"]["status"] == "completed"
    assert len(search_calls) < 15


@pytest.mark.asyncio
async def test_get_my_requests_pass2_deeplink_failure_marks_plex_degraded(
    db: Session, monkeypatch
):
    user = _make_user(db, username="pass2_fail_user")

    movies_in_radarr = []
    for i in range(3):
        title = f"Pass2 Movie {i}"
        db.add(
            RequestAudit(
                user_id=user.id,
                media_type="movie",
                title=title,
                external_id=f"rk-p2-{i}",
                backend="pulsarr",
                result="completed",
                detail=json.dumps({"year": 2024}),
            )
        )
        movies_in_radarr.append(
            {
                "id": 6000 + i,
                "title": title,
                "year": 2024,
                "tmdbId": 95000 + i,
                "hasFile": True,
                "monitored": True,
            }
        )
    db.commit()

    calls: list[str] = []

    async def fail_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        calls.append(title)
        raise IntegrationError("plex", "HTTP 403: Forbidden", status_code=403)

    async def fake_dl(_user):
        return {"available": True, "downloads": []}

    async def fake_radarr_movies():
        return movies_in_radarr

    async def fake_radarr_queue():
        return []

    async def fake_radarr_tags(_username: str):
        return set()

    async def fake_watchlist(_token: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-pass2")
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_movies)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex, "search", fail_search)

    orig_warm = media_requests.warm_plex_lookups

    async def warm_serial(titles, **kwargs):
        kwargs["concurrency"] = 1
        return await orig_warm(titles, **kwargs)

    monkeypatch.setattr(requests_router, "warm_plex_lookups", warm_serial)

    payload = await requests_router.get_my_requests(limit=50, offset=0, user=user)

    assert len(calls) == 1
    assert "plex" in payload["degraded"]
    assert all(r["plex_url"] is None for r in payload["requests"])


# ---------------------------------------------------------------------------
# 4. Agent watchlist enrichment (handlers.py)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_agent_enrich_watchlist_passes_budget_and_skips_retries_on_abort(monkeypatch):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-agent")

    recorded_kwargs: list[dict[str, Any]] = []
    search_calls: list[str] = []

    async def auth_fail_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        search_calls.append(title)
        raise IntegrationError("plex", "HTTP 401: Unauthorized", status_code=401)

    orig_warm = media_requests.warm_plex_lookups

    async def spy_warm(titles, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        kwargs["concurrency"] = 1
        return await orig_warm(titles, **kwargs)

    monkeypatch.setattr(plex, "search", auth_fail_search)
    monkeypatch.setattr(handlers, "warm_plex_lookups", spy_warm)

    raw_items = [
        {"title": f"WL Movie {i}", "year": 2024, "media_type": "movie", "rating_key": f"wl-{i}"}
        for i in range(6)
    ]

    enriched = await handlers._enrich_watchlist_items(raw_items)

    assert len(enriched) == 6
    assert len(recorded_kwargs) == 1
    assert recorded_kwargs[0]["deadline_seconds"] is not None
    assert recorded_kwargs[0]["max_titles"] is not None
    # Aborted on first 401 -> zero inline _plex_has_title or _resolve_plex_url retries.
    assert len(search_calls) == 1
    assert all(it["on_server"] is False and it["plex_url"] is None for it in enriched)


# ---------------------------------------------------------------------------
# 5. Ready watcher (push.py)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_push_ready_watcher_passes_budget_and_skips_retries_on_plex_abort(
    db: Session, monkeypatch
):
    user = _make_user(db, username="push_warmup_user")
    db.add(
        PushSubscription(
            user_id=user.id,
            endpoint="https://push.example/warmup-test",
            p256dh="p256-key",
            auth="auth-key",
        )
    )
    audits = []
    for title in ("Indexed Ready Movie", "Unindexed A", "Unindexed B", "Unindexed C"):
        audit = RequestAudit(user_id=user.id, media_type="movie", title=title, result="submitted")
        db.add(audit)
        audits.append(audit)
    db.commit()
    for audit in audits:
        db.refresh(audit)
        db.add(ReadyWatch(audit_id=audit.id, state="waiting"))
    db.commit()

    index = media_requests._AvailabilityIndex()
    index.add("Indexed Ready Movie", 2024, "movie", has_file=True, monitored=True)

    async def fake_index():
        return index

    recorded_kwargs: list[dict[str, Any]] = []
    search_calls: list[str] = []
    notified: list[str] = []

    async def auth_fail_search(title: str, limit: int = 5) -> list[dict[str, Any]]:
        search_calls.append(title)
        raise IntegrationError("plex", "HTTP 401: Unauthorized", status_code=401)

    orig_warm = media_requests.warm_plex_lookups

    async def spy_warm(titles, **kwargs):
        recorded_kwargs.append(dict(kwargs))
        kwargs["concurrency"] = 1
        return await orig_warm(titles, **kwargs)

    async def fake_notify(_user_id, _title, msg_body, url="/", tag=None):
        notified.append(msg_body)
        return 1

    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(plex, "search", auth_fail_search)
    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "warm_plex_lookups", spy_warm)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    sent = await push.check_ready_once()

    # The *arr-indexed movie still notifies; unindexed titles aborted after 1 call with 0 retries.
    assert sent == 1
    assert len(notified) == 1 and "Indexed Ready Movie" in notified[0]
    assert len(recorded_kwargs) == 1
    assert recorded_kwargs[0]["deadline_seconds"] is not None
    assert recorded_kwargs[0]["max_titles"] is not None
    assert len(search_calls) == 1
    assert push._last_ready_check_degraded is True
