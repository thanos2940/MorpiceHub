"""Tests for transient error logging via log_integration_failure and partial Pulsarr request status."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app import media_requests, subtitles
from app.agent import handlers
from app.agent.handlers import ToolContext, get_my_requests
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.discord import discord
from app.integrations.omnisub import omnisub
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr, resolve_pulsarr_user_id
from app.integrations.tautulli import tautulli
from app.models import Escalation, SubtitleRequest, User
from app.routers import requests as requests_router
from app.security import encrypt_token


def _warnings_or_higher(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


# ---------------------------------------------------------------------------
# 1. GET /api/requests/me & GET /api/subtitles/recent on open circuit breakers
# ---------------------------------------------------------------------------


def test_requests_me_open_breaker_logs_debug_only_and_populates_degraded(
    as_viewer: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(
        requests_router,
        "get_filtered_download_telemetry",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", retry_after=30)),
    )
    monkeypatch.setattr(
        requests_router,
        "build_availability_index",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=25)),
    )

    with caplog.at_level(logging.DEBUG, logger="app.routers.requests"):
        resp = as_viewer.get("/api/requests/me")

    assert resp.status_code == 200
    body = resp.json()
    assert "qbittorrent" in body["degraded"]
    assert "radarr" in body["degraded"]
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )


def test_subtitles_recent_open_breaker_logs_debug_only_and_populates_degraded(
    as_viewer: TestClient,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    viewer.tautulli_user_id = 42
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test")
    monkeypatch.setattr(tautulli, "api_key", "taut-key")
    monkeypatch.setattr(
        tautulli,
        "get_user_history",
        AsyncMock(
            return_value=[
                {"title": "Dune", "media_type": "movie", "year": 2021},
                {"title": "Severance", "media_type": "episode", "grandparent_title": "Severance", "year": 2022},
            ]
        ),
    )
    monkeypatch.setattr(
        subtitles,
        "find_library_titles_with_status",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=40)),
    )

    with caplog.at_level(logging.DEBUG, logger="app.routers.subtitles"):
        resp = as_viewer.get("/api/subtitles/recent")

    assert resp.status_code == 200
    body = resp.json()
    assert body["items"] == []
    assert "radarr" in body["degraded"]
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )


# ---------------------------------------------------------------------------
# 2. POST /api/subtitles/{request_id}/escalate Discord transient & error logs
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("discord"),
        CircuitBreakerOpenError("discord", retry_after=35),
    ],
)
def test_subtitle_escalate_discord_transient_no_error_log_and_persists(
    as_viewer: TestClient,
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    exc: IntegrationError,
):
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")
    monkeypatch.setattr(discord, "send_escalation", AsyncMock(side_effect=exc))

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-transient",
        media_type="movie",
        title="Arrival",
        year=2016,
        tmdb_id=329865,
        status="failed",
        error="No English subtitle track found",
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    with caplog.at_level(logging.DEBUG, logger="app.routers.subtitles"):
        resp = as_viewer.post(
            f"/api/subtitles/{row.id}/escalate",
            json={"message": "Still failing"},
        )

    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["delivered"] is False
    assert _warnings_or_higher(caplog.records) == []
    assert any(r.levelno == logging.DEBUG for r in caplog.records)

    esc = db.exec(select(Escalation).where(Escalation.id == data["escalation_id"])).one()
    assert "Arrival" in esc.summary


def test_subtitle_escalate_discord_non_transient_sanitizes_error_log(
    as_viewer: TestClient,
    db: Session,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")
    monkeypatch.setattr(
        discord,
        "send_escalation",
        AsyncMock(
            side_effect=IntegrationError(
                "discord",
                "HTTP 500 token=SUPER_SECRET_DISCORD_TOKEN",
                status_code=500,
            )
        ),
    )

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-real-err",
        media_type="movie",
        title="Dune",
        year=2021,
        tmdb_id=438631,
        status="failed",
        error="Timeout",
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    with caplog.at_level(logging.ERROR, logger="app.routers.subtitles"):
        resp = as_viewer.post(
            f"/api/subtitles/{row.id}/escalate",
            json={"message": "Failed again"},
        )

    assert resp.status_code == 200
    assert resp.json()["delivered"] is False
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert "SUPER_SECRET_DISCORD_TOKEN" not in errors[0].message


# ---------------------------------------------------------------------------
# 3. media_requests._fetch_pulsarr_limit_summary & remove_watchlist_request
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fetch_pulsarr_limit_summary_maintenance_and_breaker_no_warnings(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    ensure_mock = AsyncMock(return_value="pul-1")
    limit_mock = AsyncMock(return_value={"any_exceeded": False})
    monkeypatch.setattr(media_requests, "ensure_pulsarr_user_id", ensure_mock)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", limit_mock)

    # Planned maintenance short-circuits before calling Pulsarr
    set_service_maintenance("pulsarr", True)
    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        res = await media_requests._fetch_pulsarr_limit_summary(viewer, db)
    assert res is None
    assert ensure_mock.await_count == 0
    assert limit_mock.await_count == 0
    assert _warnings_or_higher(caplog.records) == []

    # Open circuit breaker logs at DEBUG only
    caplog.clear()
    set_service_maintenance("pulsarr", False)
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=20)),
    )
    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        res_cb = await media_requests._fetch_pulsarr_limit_summary(viewer, db)
    assert res_cb is None
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )


@pytest.mark.asyncio
async def test_remove_watchlist_request_maintenance_and_breaker_no_warnings(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", AsyncMock(return_value=True))
    ensure_mock = AsyncMock(return_value="pul-1")
    limit_mock = AsyncMock(return_value={"any_exceeded": False})
    monkeypatch.setattr(media_requests, "ensure_pulsarr_user_id", ensure_mock)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", limit_mock)

    # Maintenance skips quota refresh completely
    set_service_maintenance("pulsarr", True)
    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        res = await media_requests.remove_watchlist_request(
            viewer,
            db,
            plex_token="tok",
            rating_key="rk-1",
            title="Dune",
            refresh_quota=True,
        )
    assert res["ok"] is True
    assert res["quota"] is None
    assert ensure_mock.await_count == 0
    assert limit_mock.await_count == 0
    assert _warnings_or_higher(caplog.records) == []

    # Open circuit breaker logs at DEBUG only
    caplog.clear()
    set_service_maintenance("pulsarr", False)
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=15)),
    )
    with caplog.at_level(logging.DEBUG, logger="app.media_requests"):
        res_cb = await media_requests.remove_watchlist_request(
            viewer,
            db,
            plex_token="tok",
            rating_key="rk-1",
            title="Dune",
            refresh_quota=True,
        )
    assert res_cb["ok"] is True
    assert res_cb["quota"] is None
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )


# ---------------------------------------------------------------------------
# 4. PulsarrClient transient logging & get_user_requests_with_status
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pulsarr_client_methods_log_transient_errors_at_debug(
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")

    # 1) get_all_pending_approvals: list_users hits open breaker
    monkeypatch.setattr(
        pulsarr,
        "get_approval_requests",
        AsyncMock(return_value=[{"id": "1", "userId": "u1", "contentTitle": "Dune", "status": "pending"}]),
    )
    monkeypatch.setattr(
        pulsarr,
        "list_users",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=12)),
    )
    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        pending = await pulsarr.get_all_pending_approvals()
    assert len(pending) == 1
    assert _warnings_or_higher(caplog.records) == []

    # 2) _get_bulk_quota_status_cached fallback: one user hits open breaker, another succeeds
    caplog.clear()

    async def _fake_limit(uid: str, include_watchlist: bool = False):
        if uid == "u2":
            raise CircuitBreakerOpenError("pulsarr", retry_after=10)
        return {"any_exceeded": False}

    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _fake_limit)
    pulsarr._get_bulk_quota_status_cached.cache_clear()
    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        with pytest.raises(CircuitBreakerOpenError):
            await pulsarr._get_bulk_quota_status_cached(("u1", "u2"))
    assert not pulsarr._get_bulk_quota_status_cached.cache_has(pulsarr, ("u1", "u2"))
    assert _warnings_or_higher(caplog.records) == []
    assert any(r.levelno == logging.DEBUG and "aborted" in r.message for r in caplog.records)

    # 3) get_user_limit_summary: partial subcall transient errors
    caplog.clear()
    monkeypatch.undo()
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(
        pulsarr,
        "get_quota_status",
        AsyncMock(
            side_effect=[
                {"remaining": 3, "limit": 5, "used": 2},
                CircuitBreakerOpenError("pulsarr", retry_after=15),
            ]
        ),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_pending_held_count",
        AsyncMock(side_effect=ServiceMaintenanceError("pulsarr")),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_watchlist",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=15)),
    )
    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        summary = await pulsarr.get_user_limit_summary("u1", include_watchlist=True)
    assert summary["degraded"] is True
    assert set(summary["failed_subcalls"]) == {"show_quota", "pending_held_count", "watchlist"}
    assert _warnings_or_higher(caplog.records) == []

    # 4) resolve_pulsarr_user_id: transient error logs at DEBUG only
    caplog.clear()
    viewer.pulsarr_user_id = None
    monkeypatch.setattr(
        pulsarr,
        "find_user",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=20)),
    )
    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        resolved = await resolve_pulsarr_user_id(viewer)
    assert resolved is None
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
async def test_get_user_requests_with_status_and_backward_compat(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(
        pulsarr,
        "get_approval_requests",
        AsyncMock(
            return_value=[
                {
                    "userId": "u7",
                    "contentTitle": "Dune",
                    "contentType": "movie",
                    "ratingKey": "rk-1",
                    "status": "pending",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_watchlist",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=25)),
    )

    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        status_res = await pulsarr.get_user_requests_with_status("u7")
        list_res = await pulsarr.get_user_requests("u7")

    assert status_res["degraded"] is True
    assert status_res["failed_subcalls"] == ["watchlist"]
    assert status_res["degraded_reason"]
    assert len(status_res["items"]) == 1
    assert status_res["items"][0]["title"] == "Dune"

    # Backward-compatible list[dict] return type preserved
    assert isinstance(list_res, list)
    assert list_res == status_res["items"]
    assert _warnings_or_higher(caplog.records) == []


# ---------------------------------------------------------------------------
# 5. handlers.get_my_requests surfaces partial Pulsarr request degradation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_subcall", ["approval_requests", "watchlist"])
async def test_get_my_requests_handler_surfaces_partial_pulsarr_request_degradation(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failing_subcall: str,
):
    viewer.pulsarr_user_id = "pul-7"
    viewer.plex_token_encrypted = encrypt_token("plex-tok")
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", AsyncMock(return_value="pul-7"))
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(
            return_value={
                "movie": None,
                "show": None,
                "any_exceeded": False,
                "movie_exceeded": False,
                "show_exceeded": False,
                "pending_items": [],
                "watchlist_items": [],
            }
        ),
    )
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", AsyncMock(return_value=[]))

    if failing_subcall == "approval_requests":
        monkeypatch.setattr(
            pulsarr,
            "get_approval_requests",
            AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=30)),
        )
        monkeypatch.setattr(
            pulsarr,
            "get_user_watchlist",
            AsyncMock(
                return_value=[
                    {
                        "title": "Severance",
                        "media_type": "show",
                        "rating_key": "rk-2",
                        "status": "held",
                    }
                ]
            ),
        )
        expected_title = "Severance"
    else:
        monkeypatch.setattr(
            pulsarr,
            "get_approval_requests",
            AsyncMock(
                return_value=[
                    {
                        "userId": "pul-7",
                        "contentTitle": "Arrival",
                        "contentType": "movie",
                        "ratingKey": "rk-1",
                        "status": "pending",
                    }
                ]
            ),
        )
        monkeypatch.setattr(
            pulsarr,
            "get_user_watchlist",
            AsyncMock(side_effect=ServiceMaintenanceError("pulsarr")),
        )
        expected_title = "Arrival"

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    with caplog.at_level(logging.DEBUG, logger="app.integrations.pulsarr"):
        res = await get_my_requests(ctx)

    assert "error" not in res
    assert any(r["title"] == expected_title for r in res["requests"])
    assert "degraded" in res
    assert "pulsarr" in res["degraded"]
    assert "could not be loaded" in res["note"].lower()
    assert _warnings_or_higher(caplog.records) == []
