"""Unit tests for structured download maintenance keys and localized EN/EL viewer notices."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from sqlmodel import Session

from app.agent import handlers
from app.agent.handlers import (
    ToolContext,
    _enrich_watchlist_items,
    check_media,
    get_download_status,
    get_my_requests,
)
from app.integrations import downloads as downloads_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    IntegrationError,
    set_service_maintenance,
)
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import User

_RAW_SERVICE_NAMES = ("radarr", "sonarr", "qbittorrent")


def _assert_no_raw_service_names(payload: object) -> None:
    if isinstance(payload, dict):
        # maintenance_services is a structured machine-readable key required by downstream callers.
        sanitized = {k: v for k, v in payload.items() if k != "maintenance_services"}
    else:
        sanitized = payload
    serialized = json.dumps(sanitized, ensure_ascii=False).lower()
    for raw_name in _RAW_SERVICE_NAMES:
        assert raw_name not in serialized, f"Leaked raw service name {raw_name!r} in {serialized}"


def _assert_no_escalation(payload: dict) -> None:
    options = payload.get("_options") or []
    assert not any(opt.get("intent") == "escalate" for opt in options)


def _configure_download_stack(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")


# ---------------------------------------------------------------------------
# 1. get_filtered_download_telemetry structured maintenance_services
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_telemetry_partial_pause_empty_and_populated_include_maintenance_services(
    monkeypatch: pytest.MonkeyPatch,
    owner: User,
):
    _configure_download_stack(monkeypatch)
    set_service_maintenance("radarr", True)

    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(return_value={"connection_status": "connected"}),
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    # Empty authorized queue with partial maintenance
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    empty_res = await get_filtered_download_telemetry(owner)
    assert empty_res["available"] is True
    assert empty_res.get("maintenance") is None
    assert empty_res["maintenance_services"] == ["radarr"]
    assert empty_res.get("degraded", {}) == {}

    # Populated queue with partial maintenance
    sonarr_record = {
        "id": 201,
        "downloadId": "hash-show-1",
        "title": "Severance.S02E01.1080p",
        "status": "downloading",
        "trackedDownloadState": "downloading",
        "size": 1000,
        "sizeleft": 300,
        "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": []},
        "episode": {"seasonNumber": 2, "episodeNumber": 1},
    }
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[sonarr_record]))
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(
            return_value=[
                {
                    "hash": "hash-show-1",
                    "name": "Severance.S02E01.1080p",
                    "progress": 70.0,
                    "download_speed_human": "5.0 MB/s",
                    "eta_human": "2m",
                    "state": "downloading",
                }
            ]
        ),
    )

    populated_res = await get_filtered_download_telemetry(owner)
    assert populated_res["available"] is True
    assert populated_res.get("maintenance") is None
    assert populated_res["maintenance_services"] == ["radarr"]
    assert len(populated_res["downloads"]) == 1
    assert populated_res.get("degraded", {}) == {}


@pytest.mark.asyncio
async def test_telemetry_mixed_maintenance_and_error_exposes_both_keys(
    monkeypatch: pytest.MonkeyPatch,
    owner: User,
):
    _configure_download_stack(monkeypatch)
    set_service_maintenance("radarr", True)

    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "connection refused")),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 502", status_code=502)),
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    res = await get_filtered_download_telemetry(owner)
    assert res["available"] is False
    assert res.get("maintenance") is None
    assert res["maintenance_services"] == ["radarr"]
    assert set(res["degraded"].keys()) == {"qbittorrent", "sonarr"}


@pytest.mark.asyncio
async def test_telemetry_all_paused_includes_maintenance_services(
    monkeypatch: pytest.MonkeyPatch,
    owner: User,
):
    _configure_download_stack(monkeypatch)
    set_service_maintenance("qbittorrent", True)
    set_service_maintenance("radarr", True)
    set_service_maintenance("sonarr", True)

    res = await get_filtered_download_telemetry(owner)
    assert res["available"] is False
    assert res["maintenance"] is True
    assert res["maintenance_services"] == ["qbittorrent", "radarr", "sonarr"]


# ---------------------------------------------------------------------------
# 2. get_download_status localized notices & zero raw service names (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_partial_maintenance_all_four_branches(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
):
    viewer.locale = locale
    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(downloads_mod, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(pulsarr, "base_url", None)

    expected_label = "η διαχείριση ταινιών" if locale == "el" else "the movie manager"
    expected_maint = "συντήρηση" if locale == "el" else "planned maintenance"

    # Branch 1: unavailable (mixed maintenance + failure)
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "downloads": [],
                "reason": "Sonarr is not responding; Radarr is in maintenance mode",
                "degraded": {"sonarr": "HTTP 502"},
                "maintenance_services": ["radarr"],
            }
        ),
    )
    unavail = await get_download_status(ctx)
    assert unavail["available"] is False
    assert unavail["maintenance"] is True
    assert expected_label in unavail["maintenance_note"]
    assert expected_maint in unavail["note"].lower()
    assert "degraded" not in unavail
    _assert_no_raw_service_names(unavail)

    # Branch 2: query match during partial maintenance
    active_item = {
        "title": "Severance S02E01",
        "name": "Severance S02E01",
        "progress": 62.5,
        "download_speed_human": "8.0 MB/s",
        "eta_human": "4m",
        "state": "downloading",
        "has_live_speed": True,
    }
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [active_item],
                "total_download_speed_human": "8.0 MB/s",
                "maintenance_services": ["radarr"],
            }
        ),
    )
    monkeypatch.setattr(
        downloads_mod,
        "find_user_download",
        AsyncMock(return_value=active_item),
    )
    matched = await get_download_status(ctx, query="Severance")
    assert matched["found"] is True
    assert matched["maintenance"] is True
    assert expected_label in matched["note"]
    assert expected_maint in matched["note"].lower()
    _assert_no_escalation(matched)
    _assert_no_raw_service_names(matched)

    # Branch 3: query miss during partial maintenance
    monkeypatch.setattr(
        downloads_mod,
        "find_user_download",
        AsyncMock(return_value=None),
    )
    missed = await get_download_status(ctx, query="Dune")
    assert missed["found"] is False
    assert missed["maintenance"] is True
    assert expected_label in missed["note"]
    assert expected_maint in missed["note"].lower()
    if locale == "el":
        assert "No download matching" not in missed["note"]
    _assert_no_escalation(missed)
    _assert_no_raw_service_names(missed)

    # Branch 4a: empty queue during partial maintenance
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "total_download_speed_human": "0 B/s",
                "maintenance_services": ["radarr"],
            }
        ),
    )
    empty = await get_download_status(ctx)
    assert empty["count"] == 0
    assert empty["maintenance"] is True
    assert expected_label in empty["note"]
    assert expected_maint in empty["note"].lower()
    assert "no active downloads in progress" not in empty["note"].lower()
    _assert_no_escalation(empty)
    _assert_no_raw_service_names(empty)

    # Branch 4b: populated queue during partial maintenance
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [active_item],
                "total_download_speed_human": "8.0 MB/s",
                "maintenance_services": ["radarr"],
            }
        ),
    )
    populated = await get_download_status(ctx)
    assert populated["count"] == 1
    assert populated["maintenance"] is True
    assert expected_label in populated["note"]
    assert expected_maint in populated["note"].lower()
    _assert_no_escalation(populated)
    _assert_no_raw_service_names(populated)


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_unavailable_maintenance_plus_breaker_no_escalation(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
):
    viewer.locale = locale
    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(downloads_mod, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": False,
                "downloads": [],
                "degraded": {"sonarr": "circuit breaker open"},
                "circuit_breakers": {"sonarr": 25},
                "maintenance_services": ["radarr"],
            }
        ),
    )

    res = await get_download_status(ctx)
    assert res["available"] is False
    assert res["maintenance"] is True
    assert res["circuit_breaker_open"] is True
    _assert_no_escalation(res)
    _assert_no_raw_service_names(res)


# ---------------------------------------------------------------------------
# 3. _enrich_watchlist_items & get_my_requests partial maintenance (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_enrich_watchlist_items_records_partial_maintenance_when_available_true(
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(handlers, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        handlers,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "maintenance_services": ["radarr"],
            }
        ),
    )
    monkeypatch.setattr(
        handlers,
        "build_availability_index",
        AsyncMock(return_value=handlers._AvailabilityIndex()),
    )

    telemetry_state: dict = {}
    items = [{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-1"}]
    enriched = await _enrich_watchlist_items(items, user=viewer, telemetry_state=telemetry_state)

    assert len(enriched) == 1
    assert telemetry_state.get("unavailable") is None
    assert telemetry_state["maintenance"] is True
    assert telemetry_state["maintenance_services"] == ["radarr"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_my_requests_surfaces_partial_maintenance_without_escalation(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
):
    viewer.locale = locale
    viewer.pulsarr_user_id = "42"
    ctx = ToolContext(user=viewer, session=db)

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", AsyncMock(return_value="42"))
    monkeypatch.setattr(
        pulsarr,
        "get_user_requests",
        AsyncMock(return_value=[{"title": "Dune", "media_type": "movie", "status": "approved"}]),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(
            return_value={
                "any_exceeded": False,
                "movie_exceeded": False,
                "show_exceeded": False,
                "movie": {"used": 1, "limit": 5, "remaining": 4, "exceeded": False},
                "show": None,
                "watchlist_items": [
                    {"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-1"}
                ],
            }
        ),
    )
    monkeypatch.setattr(handlers, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        handlers,
        "get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "maintenance_services": ["radarr"],
            }
        ),
    )
    monkeypatch.setattr(
        handlers,
        "build_availability_index",
        AsyncMock(return_value=handlers._AvailabilityIndex()),
    )

    res = await get_my_requests(ctx)
    assert res["maintenance"] is True
    assert "degraded" not in res
    _assert_no_escalation(res)
    if locale == "el":
        assert "η διαχείριση ταινιών" in res["note"]
        assert "συντήρηση" in res["note"]
    else:
        assert "the movie manager" in res["note"]
        assert "planned maintenance" in res["note"].lower()
    _assert_no_raw_service_names(res)


# ---------------------------------------------------------------------------
# 4. check_media localized fallback notes & partial-error suffixes (EN + EL)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize("state", ["downloading", "paused", "completed", "stalled"])
async def test_check_media_fallback_download_localized_without_qbittorrent(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
    state: str,
):
    viewer.locale = locale
    ctx = ToolContext(user=viewer, session=db)

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(
        radarr,
        "describe",
        AsyncMock(side_effect=IntegrationError("radarr", "radarr offline")),
    )
    monkeypatch.setattr(
        downloads_mod,
        "find_user_download",
        AsyncMock(
            return_value={
                "title": "Arrival (2016)",
                "name": "Arrival.2016.1080p",
                "state": state,
                "progress": 55.0,
                "download_speed_human": "6.0 MB/s",
                "eta_human": "5m",
                "has_live_speed": True,
            }
        ),
    )

    res = await check_media(ctx, title="Arrival", media_type="movie")
    assert res["found"] is True
    _assert_no_raw_service_names(res)
    if locale == "el":
        assert "υπηρεσία λήψεων" in res["note"]
        assert "η διαχείριση ταινιών δεν ανταποκρίθηκε" in res["partial"]
        assert "did not respond" not in res["partial"]
    else:
        assert "the download service" in res["note"]
        assert "the movie manager did not respond" in res["partial"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_check_media_not_found_note_localized_error_suffix(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    locale: str,
):
    viewer.locale = locale
    ctx = ToolContext(user=viewer, session=db)

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    monkeypatch.setattr(
        radarr,
        "describe",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 503", status_code=503)),
    )

    res = await check_media(ctx, title="Nonexistent Title", media_type="movie")
    assert res["found"] is False
    _assert_no_raw_service_names(res)
    if locale == "el":
        assert "Σημείωση: η διαχείριση ταινιών δεν ανταποκρίθηκε." in res["note"]
        assert "Note:" not in res["note"]
        assert "did not respond" not in res["note"]
        assert "No match." not in res["note"]
    else:
        assert "Note: the movie manager did not respond." in res["note"]
