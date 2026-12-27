"""Unit tests for centralized planned-maintenance handling in AI chat handlers and loop."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest

from app import subtitles
from app.agent.handlers import ToolContext
from app.agent.loop import _dispatch, execute_confirmation, pending
from app.agent.prompt import build_system_instruction
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    set_service_maintenance,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import OmnisubMaintenanceError, omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import Role, User

INTERNAL_SERVICE_NAMES = (
    "radarr",
    "sonarr",
    "pulsarr",
    "omnisub",
    "qbittorrent",
    "tautulli",
    "maintainerr",
)


def _warnings_or_higher(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


def _info_records(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno == logging.INFO]


def _assert_plain_maintenance_text(text: str, locale: str) -> None:
    lower = text.lower()
    for internal in INTERNAL_SERVICE_NAMES:
        assert internal not in lower, f"Leaked internal service name {internal!r} in {text!r}"
    if locale == "el":
        assert "συντήρηση" in lower
    else:
        assert "maintenance" in lower


def _configure_client(monkeypatch, client, url: str = "http://service.test") -> None:
    monkeypatch.setattr(client, "base_url", url)
    if hasattr(client, "api_key"):
        monkeypatch.setattr(client, "api_key", "test-api-key")
    if hasattr(client, "token"):
        monkeypatch.setattr(client, "token", "test-token")


def _make_ctx(
    user: User,
    db,
    *,
    locale: str = "en",
    plex_token: str | None = "plex-tok",
) -> ToolContext:
    user.locale = locale
    user.tautulli_user_id = user.tautulli_user_id or "42"
    user.pulsarr_user_id = user.pulsarr_user_id or "pulsarr-42"
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db, conversation_id=1)
    ctx.plex_token = lambda: plex_token  # type: ignore[method-assign]
    return ctx


# ---------------------------------------------------------------------------
# 1. Single-service read & prepare handlers via _dispatch (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments", "service_name"),
    [
        ("get_my_playback", {}, "tautulli"),
        ("get_my_playback_history", {}, "tautulli"),
        ("get_server_load", {}, "tautulli"),
        ("get_media_tracks", {"title": "Dune"}, "plex"),
        ("get_playback_logs", {}, "plex"),
        ("get_my_requests", {}, "pulsarr"),
        ("request_media", {"title": "Arrival"}, "plex-discover"),
        ("remove_from_watchlist", {"title": "Arrival"}, "plex-discover"),
        ("rescue_leaving_soon", {"title": "Arrival"}, "maintainerr"),
        ("download_media", {"title": "Arrival", "media_type": "movie"}, "radarr"),
    ],
)
async def test_dispatch_handles_service_maintenance_error_uniformly(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
    service_name: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    err = ServiceMaintenanceError(service_name)

    _configure_client(monkeypatch, tautulli, "http://tautulli.test")
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, pulsarr, "http://pulsarr.test")
    _configure_client(monkeypatch, maintainerr, "http://maintainerr.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    monkeypatch.setattr(tautulli, "get_user_sessions", AsyncMock(side_effect=err))
    monkeypatch.setattr(tautulli, "get_history", AsyncMock(side_effect=err), raising=False)
    monkeypatch.setattr(tautulli, "get_user_history", AsyncMock(side_effect=err), raising=False)
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(side_effect=err))
    monkeypatch.setattr(tautulli, "get_users", AsyncMock(return_value=[]))
    monkeypatch.setattr(plex, "search", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex, "get_server_log", AsyncMock(side_effect=err))
    monkeypatch.setattr(pulsarr, "get_user_requests", AsyncMock(side_effect=err))
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex_discover, "search", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(side_effect=err))
    monkeypatch.setattr(maintainerr, "get_leaving_soon", AsyncMock(side_effect=err))
    monkeypatch.setattr(radarr, "lookup", AsyncMock(side_effect=err))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, tool_name, arguments)

    assert result["maintenance"] is True
    assert "_options" not in result
    _assert_plain_maintenance_text(result["error"], locale)
    assert "do not offer to notify" in result["note"].lower()
    assert _warnings_or_higher(caplog.records) == []
    assert _info_records(caplog.records)


@pytest.mark.asyncio
async def test_genuine_outage_still_warns_and_attaches_escalation_chip(
    viewer: User,
    db,
    monkeypatch,
    caplog,
):
    ctx = _make_ctx(viewer, db, locale="en")
    _configure_client(monkeypatch, tautulli, "http://tautulli.test")
    monkeypatch.setattr(
        tautulli,
        "get_user_sessions",
        AsyncMock(side_effect=IntegrationError("tautulli", "connection refused")),
    )

    with caplog.at_level(logging.WARNING, logger="app.agent"):
        result = await _dispatch(ctx, "get_my_playback", {})

    assert "maintenance" not in result
    assert "not responding" in result["error"].lower()
    assert result.get("_options")
    assert len(_warnings_or_higher(caplog.records)) == 1


# ---------------------------------------------------------------------------
# 2. Download telemetry maintenance (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_preserves_telemetry_maintenance_flag(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    from app.integrations import downloads as downloads_mod

    ctx = _make_ctx(viewer, db, locale=locale)
    monkeypatch.setattr(downloads_mod, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "maintenance": True,
                "downloads": [],
                "reason": "Radarr is in maintenance mode; Sonarr is in maintenance mode",
            }
        ),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "get_download_status", {})

    assert result["available"] is False
    assert result["maintenance"] is True
    assert "_options" not in result
    _assert_plain_maintenance_text(result["error"], locale)
    assert _warnings_or_higher(caplog.records) == []
    assert _info_records(caplog.records)


@pytest.mark.asyncio
async def test_get_download_status_outage_without_maintenance_keeps_escalation_chip(
    viewer: User,
    db,
    monkeypatch,
):
    from app.integrations import downloads as downloads_mod

    ctx = _make_ctx(viewer, db, locale="en")
    monkeypatch.setattr(downloads_mod, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "downloads": [],
                "reason": "Radarr is not responding",
                "degraded": {"radarr": "timeout"},
            }
        ),
    )

    result = await _dispatch(ctx, "get_download_status", {})

    assert result["available"] is False
    assert "maintenance" not in result
    assert "degraded" not in result
    assert result.get("_options")
    assert "the movie manager" in result["error"].lower()
    assert "radarr" not in result["error"].lower()


# ---------------------------------------------------------------------------
# 3. Subtitle handlers with OmnisubMaintenanceError (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments", "whole_show"),
    [
        ("check_subtitles", {"title": "Arrival"}, False),
        ("request_subtitles", {"title": "Arrival"}, False),
        ("request_subtitles", {"title": "Severance", "media_type": "show"}, True),
        (
            "fix_subtitle_timing",
            {"title": "Arrival", "direction": "early", "amount_ms": 500},
            False,
        ),
    ],
)
async def test_subtitle_handlers_return_localized_maintenance_without_warning(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
    whole_show: bool,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")

    if whole_show:
        lib_item = {
            "media_type": "show",
            "title": "Severance",
            "year": 2022,
            "tvdb_id": 371980,
            "seasons": [
                {"season": 1, "episode_file_count": 9},
                {"season": 2, "episode_file_count": 10},
            ],
        }
    else:
        lib_item = {
            "media_type": "movie",
            "title": "Arrival",
            "year": 2016,
            "tmdb_id": 329865,
        }

    monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[lib_item]))
    monkeypatch.setattr(subtitles, "lookup", AsyncMock(side_effect=OmnisubMaintenanceError()))
    monkeypatch.setattr(subtitles, "show_plan", AsyncMock(side_effect=OmnisubMaintenanceError()))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, tool_name, arguments)

    assert result["maintenance"] is True
    assert result["error"] == subtitles.error_message("maintenance", locale)
    assert "_options" not in result
    assert "do not offer to notify" in result["note"].lower()
    _assert_plain_maintenance_text(result["error"], locale)
    assert _warnings_or_higher(caplog.records) == []
    assert _info_records(caplog.records)


# ---------------------------------------------------------------------------
# 4. Multi-service asyncio.gather handlers (partial & full maintenance)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_check_media_partial_maintenance_returns_active_results_without_escalation(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, plex, "http://plex.test")
    monkeypatch.setattr(pulsarr, "base_url", None)

    monkeypatch.setattr(
        radarr, "describe", AsyncMock(side_effect=ServiceMaintenanceError("radarr"))
    )
    monkeypatch.setattr(
        sonarr,
        "describe",
        AsyncMock(
            return_value={
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "available": True,
                "in_library": True,
                "seasons": [],
            }
        ),
    )
    monkeypatch.setattr(
        plex,
        "search",
        AsyncMock(return_value=[{"title": "Severance", "year": 2022, "media_type": "show"}]),
    )
    monkeypatch.setattr(sonarr, "get_tags", AsyncMock(return_value=[]))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "check_media", {"title": "Severance"})

    assert result["found"] is True
    assert result["title"] == "Severance"
    assert result["maintenance"] is True
    assert "partial" not in result
    assert "_options" not in result
    _assert_plain_maintenance_text(result["maintenance_note"], locale)
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_check_media_all_services_in_maintenance_returns_maintenance_payload(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, plex, "http://plex.test")
    monkeypatch.setattr(radarr, "describe", AsyncMock(side_effect=ServiceMaintenanceError("radarr")))
    monkeypatch.setattr(sonarr, "describe", AsyncMock(side_effect=ServiceMaintenanceError("sonarr")))
    monkeypatch.setattr(plex, "search", AsyncMock(side_effect=ServiceMaintenanceError("plex")))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "check_media", {"title": "Arrival"})

    assert result["maintenance"] is True
    assert "_options" not in result
    _assert_plain_maintenance_text(result["error"], locale)
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_whats_new_all_services_in_maintenance_returns_maintenance_payload(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(plex, "get_recently_added", AsyncMock(side_effect=ServiceMaintenanceError("plex")))
    monkeypatch.setattr(radarr, "get_calendar", AsyncMock(side_effect=ServiceMaintenanceError("radarr")))
    monkeypatch.setattr(sonarr, "get_calendar", AsyncMock(side_effect=ServiceMaintenanceError("sonarr")))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})

    assert result["maintenance"] is True
    assert "_options" not in result
    _assert_plain_maintenance_text(result["error"], locale)
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_whats_new_partial_maintenance_returns_active_results_without_escalation(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    monkeypatch.setattr(
        plex,
        "get_recently_added",
        AsyncMock(return_value=[{"title": "Dune: Part Two", "media_type": "movie", "year": 2024}]),
    )
    monkeypatch.setattr(
        radarr, "get_calendar", AsyncMock(side_effect=ServiceMaintenanceError("radarr"))
    )
    monkeypatch.setattr(
        sonarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                {
                    "title": "Episode 1",
                    "seasonNumber": 2,
                    "episodeNumber": 1,
                    "airDateUtc": "2026-12-20T00:00:00Z",
                    "series": {"title": "Severance", "year": 2022},
                }
            ]
        ),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})

    assert result["recently_added_count"] == 1
    assert result["upcoming_count"] == 1
    assert result["maintenance"] is True
    assert "partial" not in result
    assert "_options" not in result
    _assert_plain_maintenance_text(result["maintenance_note"], locale)
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
async def test_prepare_download_media_partial_maintenance_uses_active_service(
    viewer: User,
    db,
    monkeypatch,
    caplog,
):
    ctx = _make_ctx(viewer, db, locale="en")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(
        radarr, "lookup", AsyncMock(side_effect=ServiceMaintenanceError("radarr"))
    )
    monkeypatch.setattr(
        sonarr,
        "lookup",
        AsyncMock(return_value=[{"title": "Severance", "year": 2022, "tvdbId": 371980}]),
    )
    monkeypatch.setattr(
        sonarr,
        "get_by_external_id",
        AsyncMock(return_value={"id": 1, "title": "Severance", "monitored": True, "tags": []}),
    )
    monkeypatch.setattr(
        "app.agent.handlers.is_library_item_research_allowed",
        AsyncMock(return_value=True),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, "download_media", {"title": "Severance"})

    assert result["confirmation"]["kind"] == "download_media"
    assert result["confirmation"]["media_type"] == "show"
    assert _warnings_or_higher(caplog.records) == []


# ---------------------------------------------------------------------------
# 5. execute_confirmation keeps token retryable on ServiceMaintenanceError
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("kind", "payload", "role", "service_name"),
    [
        (
            "remove_from_watchlist",
            {"kind": "remove_from_watchlist", "title": "Arrival", "rating_key": "rk-1"},
            Role.USER,
            "plex-discover",
        ),
        (
            "rescue_leaving_soon",
            {
                "kind": "rescue_leaving_soon",
                "title": "Arrival",
                "media_server_id": "ms-1",
                "collection_id": 7,
            },
            Role.USER,
            "maintainerr",
        ),
        (
            "download_media",
            {
                "kind": "download_media",
                "media_type": "movie",
                "title": "Arrival",
                "tmdb_id": 329865,
            },
            Role.USER,
            "radarr",
        ),
        (
            "request_subtitles",
            {
                "kind": "request_subtitles",
                "item": {"media_type": "movie", "title": "Arrival", "tmdb_id": 329865},
            },
            Role.USER,
            "omnisub",
        ),
        (
            "fix_subtitle_timing",
            {
                "kind": "fix_subtitle_timing",
                "item": {"media_type": "movie", "title": "Arrival", "tmdb_id": 329865},
                "direction": "early",
                "amount_ms": 500,
            },
            Role.USER,
            "omnisub",
        ),
        (
            "admin_review_pulsarr_approval",
            {
                "kind": "admin_review_pulsarr_approval",
                "request_id": "req-9",
                "decision": "approve",
                "title": "Arrival",
            },
            Role.ADMIN,
            "pulsarr",
        ),
    ],
)
async def test_execute_confirmation_returns_retryable_maintenance_and_keeps_token(
    viewer: User,
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    kind: str,
    payload: dict,
    role: Role,
    service_name: str,
):
    user = owner if role == Role.ADMIN else viewer
    ctx = _make_ctx(user, db, locale=locale)
    err = (
        OmnisubMaintenanceError()
        if service_name == "omnisub"
        else ServiceMaintenanceError(service_name)
    )

    _configure_client(monkeypatch, pulsarr, "http://pulsarr.test")
    monkeypatch.setattr(
        "app.agent.handlers.remove_watchlist_request", AsyncMock(side_effect=err)
    )
    monkeypatch.setattr(maintainerr, "rescue_item", AsyncMock(side_effect=err))
    monkeypatch.setattr(
        "app.agent.handlers.dispatch_arr_auto_search", AsyncMock(side_effect=err)
    )
    monkeypatch.setattr(subtitles, "submit", AsyncMock(side_effect=err))
    monkeypatch.setattr(subtitles, "shift_timing", AsyncMock(side_effect=err))
    monkeypatch.setattr(pulsarr, "approve_request", AsyncMock(side_effect=err))

    token = pending.add(user.id or 0, 99, payload)

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await execute_confirmation(ctx, token, choice=None)

    assert result["ok"] is False
    assert result["retryable"] is True
    assert result["maintenance"] is True
    assert result["conversation_id"] == 99
    _assert_plain_maintenance_text(result["message"], locale)
    assert _warnings_or_higher(caplog.records) == []
    assert _info_records(caplog.records)

    # Token must remain claimable/retryable after maintenance failure.
    reclaimed = pending.claim(token, user.id or 0)
    assert reclaimed is not None
    pending.consume(token)


# ---------------------------------------------------------------------------
# 6. System prompt includes planned maintenance rule
# ---------------------------------------------------------------------------


def test_system_prompt_instructs_no_owner_escalation_on_maintenance(viewer: User):
    instruction = build_system_instruction(viewer)
    assert "`maintenance: true`" in instruction
    assert "planned maintenance" in instruction.lower()


# ---------------------------------------------------------------------------
# 7. Subtitle library lookup outages (Radarr/Sonarr maintenance, circuit
#    breaker, generic degraded, and partial single-Arr outages — EN + EL)
# ---------------------------------------------------------------------------


def _assert_no_internal_service_names(text: str) -> None:
    lower = text.lower()
    for internal in INTERNAL_SERVICE_NAMES:
        assert internal not in lower, f"Leaked internal service name {internal!r} in {text!r}"


def _assert_plain_circuit_breaker_text(text: str, retry_after: int, locale: str) -> None:
    _assert_no_internal_service_names(text)
    if locale == "el":
        assert f"{retry_after} δευτερόλεπτα" in text
    else:
        assert f"{retry_after}s" in text


@pytest.mark.asyncio
async def test_find_library_titles_with_status_records_circuit_breaker_max_retry(
    monkeypatch,
    caplog,
):
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(
        radarr,
        "get_library_movies",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", 42)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_library_series",
        AsyncMock(
            return_value=[
                {
                    "id": 10,
                    "tvdbId": 371980,
                    "title": "Severance",
                    "year": 2022,
                    "statistics": {"episodeFileCount": 9},
                    "seasons": [{"seasonNumber": 1, "statistics": {"episodeFileCount": 9}}],
                }
            ]
        ),
    )
    monkeypatch.setattr(
        sonarr,
        "lookup",
        AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", 19)),
    )

    with caplog.at_level(logging.WARNING, logger="app.subtitles"):
        # Query misses local title "Severance" so Sonarr runs external fallback and hits breaker.
        result = await subtitles.find_library_titles_with_status("Unmatched Localized Title")

    assert result.items == []
    assert result.maintenance == []
    assert result.circuit_breaker == {"radarr": 42, "sonarr": 19}
    assert "radarr" in result.degraded
    assert "sonarr" in result.degraded
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments"),
    [
        ("check_subtitles", {"title": "Arrival", "media_type": "movie"}),
        ("request_subtitles", {"title": "Arrival", "media_type": "movie"}),
        (
            "fix_subtitle_timing",
            {"title": "Arrival", "media_type": "movie", "direction": "early", "amount_ms": 500},
        ),
    ],
)
@pytest.mark.parametrize("service_name", ["radarr", "sonarr"])
async def test_subtitle_handlers_arr_planned_maintenance_en_el(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
    service_name: str,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    call_args = dict(arguments)
    call_args["media_type"] = "movie" if service_name == "radarr" else "show"
    if tool_name == "fix_subtitle_timing" and service_name == "sonarr":
        call_args["season"] = 1
        call_args["episode"] = 1

    set_service_maintenance(service_name, True)
    with caplog.at_level(logging.INFO, logger="app"):
        result = await _dispatch(ctx, tool_name, call_args)

    assert result["maintenance"] is True
    assert result["retryable"] is True
    assert "_options" not in result
    assert "found" not in result
    assert "not on the server" not in result["error"].lower()
    _assert_plain_maintenance_text(result["error"], locale)
    assert "do not offer to notify" in result["note"].lower()
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments"),
    [
        ("check_subtitles", {"title": "Arrival"}),
        ("request_subtitles", {"title": "Arrival"}),
        (
            "fix_subtitle_timing",
            {"title": "Arrival", "direction": "late", "amount_ms": 400},
        ),
    ],
)
async def test_subtitle_handlers_both_arr_maintenance_uses_media_label(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    set_service_maintenance("radarr", True)
    set_service_maintenance("sonarr", True)

    with caplog.at_level(logging.INFO, logger="app"):
        result = await _dispatch(ctx, tool_name, arguments)

    assert result["maintenance"] is True
    assert "_options" not in result
    _assert_plain_maintenance_text(result["error"], locale)
    if locale == "el":
        assert "υπηρεσίες πολυμέσων" in result["error"].lower()
    else:
        assert "media services" in result["error"].lower()
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments"),
    [
        ("check_subtitles", {"title": "Arrival"}),
        ("request_subtitles", {"title": "Arrival"}),
        (
            "fix_subtitle_timing",
            {"title": "Arrival", "direction": "early", "amount_ms": 500},
        ),
    ],
)
@pytest.mark.parametrize(
    ("radarr_retry", "sonarr_retry", "expected_retry"),
    [
        (37, None, 37),
        (None, 53, 53),
        (18, 64, 64),
    ],
)
async def test_subtitle_handlers_arr_circuit_breaker_reports_exact_retry_after(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
    radarr_retry: int | None,
    sonarr_retry: int | None,
    expected_retry: int,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    if radarr_retry is not None:
        monkeypatch.setattr(
            radarr,
            "get_library_movies",
            AsyncMock(side_effect=CircuitBreakerOpenError("radarr", radarr_retry)),
        )
    else:
        monkeypatch.setattr(radarr, "get_library_movies", AsyncMock(return_value=[]))

    if sonarr_retry is not None:
        monkeypatch.setattr(
            sonarr,
            "get_library_series",
            AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", sonarr_retry)),
        )
    else:
        monkeypatch.setattr(sonarr, "get_library_series", AsyncMock(return_value=[]))

    with caplog.at_level(logging.INFO, logger="app"):
        result = await _dispatch(ctx, tool_name, arguments)

    assert result["circuit_breaker_open"] is True
    assert result["retryable"] is True
    assert result["retry_after"] == expected_retry
    assert "_options" not in result
    assert "found" not in result
    _assert_plain_circuit_breaker_text(result["error"], expected_retry, locale)
    assert _warnings_or_higher(caplog.records) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments"),
    [
        ("check_subtitles", {"title": "Arrival", "media_type": "movie"}),
        ("request_subtitles", {"title": "Arrival", "media_type": "movie"}),
        (
            "fix_subtitle_timing",
            {"title": "Arrival", "media_type": "movie", "direction": "early", "amount_ms": 500},
        ),
    ],
)
async def test_subtitle_handlers_arr_generic_degraded_forbids_request_offer(
    viewer: User,
    db,
    monkeypatch,
    locale: str,
    tool_name: str,
    arguments: dict,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(
        radarr,
        "get_library_movies",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 503: upstream down", status_code=503)),
    )

    result = await _dispatch(ctx, tool_name, arguments)

    assert "error" in result
    assert result.get("retryable") is True
    assert "found" not in result
    assert "not on the server" not in result["error"].lower()
    _assert_no_internal_service_names(result["error"])
    assert "do not offer to request" in result["note"].lower()
    assert "do not say the title is missing" in result["note"].lower()
    if locale == "el":
        assert "δεν ήταν δυνατό να ελεγχθεί" in result["error"]
    else:
        assert "could not be checked" in result["error"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize("outage_kind", ["maintenance", "circuit_breaker", "degraded"])
@pytest.mark.parametrize(
    ("tool_name", "arguments"),
    [
        ("check_subtitles", {"title": "Severance", "season": 1}),
        ("request_subtitles", {"title": "Severance", "season": 1}),
        (
            "fix_subtitle_timing",
            {"title": "Severance", "direction": "early", "amount_ms": 500, "season": 1, "episode": 1},
        ),
    ],
)
async def test_subtitle_handlers_partial_single_arr_outage_attaches_localized_note(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    outage_kind: str,
    tool_name: str,
    arguments: dict,
):
    ctx = _make_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    if outage_kind == "maintenance":
        set_service_maintenance("radarr", True)
    elif outage_kind == "circuit_breaker":
        monkeypatch.setattr(
            radarr,
            "get_library_movies",
            AsyncMock(side_effect=CircuitBreakerOpenError("radarr", 45)),
        )
    else:
        monkeypatch.setattr(
            radarr,
            "get_library_movies",
            AsyncMock(side_effect=IntegrationError("radarr", "HTTP 502: bad gateway", status_code=502)),
        )

    monkeypatch.setattr(
        sonarr,
        "get_library_series",
        AsyncMock(
            return_value=[
                {
                    "id": 10,
                    "tvdbId": 371980,
                    "title": "Severance",
                    "year": 2022,
                    "statistics": {"episodeFileCount": 9},
                    "seasons": [{"seasonNumber": 1, "statistics": {"episodeFileCount": 9}}],
                }
            ]
        ),
    )

    if tool_name == "fix_subtitle_timing":
        lookup_payload = {
            "language": "el",
            "episodes": [{"episode": 1, "state": "available", "origin": "ai", "detail": "srt"}],
            "summary": {"available": 1},
        }
    else:
        lookup_payload = {
            "language": "el",
            "episodes": [{"episode": 1, "state": "requestable", "origin": "english", "detail": ""}],
            "summary": {"requestable": 1},
        }
    monkeypatch.setattr(subtitles, "lookup", AsyncMock(return_value=lookup_payload))

    with caplog.at_level(logging.INFO, logger="app"):
        result = await _dispatch(ctx, tool_name, arguments)

    if tool_name == "check_subtitles":
        assert result["found"] is True
        assert result["title"] == "Severance"
    else:
        assert result["confirmation"]["item"]["title"] == "Severance"

    if outage_kind == "maintenance":
        assert result["maintenance"] is True
        _assert_plain_maintenance_text(result["maintenance_note"], locale)
        assert "_options" not in result
        assert _warnings_or_higher(caplog.records) == []
    elif outage_kind == "circuit_breaker":
        assert result["circuit_breaker_open"] is True
        assert result["retry_after"] == 45
        _assert_plain_circuit_breaker_text(result["circuit_breaker_note"], 45, locale)
        assert "_options" not in result
        assert _warnings_or_higher(caplog.records) == []
    else:
        assert "partial" in result
        _assert_no_internal_service_names(result["partial"])
        if locale == "el":
            assert "διαχείριση ταινιών" in result["partial"].lower()
        else:
            assert "movie manager" in result["partial"].lower()

