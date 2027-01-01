"""Targeted unit tests for viewer fallback handlers in app.agent.handlers.

Covers bilingual (EN/EL) degradation paths across:
- get_my_requests (unlinked Plex watchlist fallback, Pulsarr errors, quota-exceeded chips)
- check_media & _resolve_plex_url_from_hits (Plex-only fallback, Arr outages, held_by_limit chips)
- get_media_tracks (TV episode lookup, S01E01 sampling, year-in-title stripping, missing Greek subs chip)
- search_guides (cross-locale section-only lookup)
- execute_contact_owner (Discord webhook success/failure copy, admin push resilience)
"""

from __future__ import annotations

from dataclasses import replace
import logging

import pytest
from sqlmodel import Session, select

from app import push
from app.agent import handlers
from app.agent.handlers import (
    ToolContext,
    _resolve_plex_url_from_hits,
    check_media,
    execute_contact_owner,
    get_download_status,
    get_media_tracks,
    get_my_requests,
    search_guides,
)
from app.config import settings
from app.guides import get_guide
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.discord import discord
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import Escalation, Role, User
from app.security import encrypt_token


@pytest.fixture(autouse=True)
def hermetic_integrations(monkeypatch):
    """Disable all live integrations by default so each test opts in explicitly."""
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(plex, "token", None)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(qbittorrent, "username", None)
    monkeypatch.setattr(qbittorrent, "password", None)
    monkeypatch.setattr(omnisub, "base_url", None)
    monkeypatch.setattr(omnisub, "api_key", None)
    monkeypatch.setattr(discord, "webhook_url", None)
    monkeypatch.setattr(settings, "plex_machine_id", None)
    monkeypatch.setattr(settings, "owner_display_name", "Thanos")


def _make_ctx(
    db: Session,
    *,
    locale: str = "en",
    pulsarr_user_id: str | None = "7",
    with_plex_token: bool = True,
    role: Role = Role.USER,
    can_request: bool = True,
) -> ToolContext:
    user = User(
        plex_uuid=f"uuid-{locale}-{pulsarr_user_id or 'unlinked'}-{role.value}-{can_request}",
        plex_user_id="1001",
        username="nikos",
        tautulli_user_id="1001",
        pulsarr_user_id=pulsarr_user_id,
        plex_token_encrypted=encrypt_token("plex-token-secret") if with_plex_token else None,
        locale=locale,
        role=role,
        can_request=can_request,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return ToolContext(user=user, session=db, conversation_id=None)


def _enable_plex(monkeypatch, machine_id: str = "machine-abc") -> None:
    monkeypatch.setattr(plex, "base_url", "http://plex.local:32400")
    monkeypatch.setattr(plex, "token", "plex-server-token")
    monkeypatch.setattr(settings, "plex_machine_id", machine_id)


def _enable_pulsarr(monkeypatch) -> None:
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")


def _enable_radarr(monkeypatch) -> None:
    monkeypatch.setattr(radarr, "base_url", "http://radarr.local:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    async def _empty_tags():
        return []

    monkeypatch.setattr(radarr, "get_tags", _empty_tags)


def _enable_sonarr(monkeypatch) -> None:
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.local:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    async def _empty_tags():
        return []

    monkeypatch.setattr(sonarr, "get_tags", _empty_tags)


def _enable_omnisub(monkeypatch) -> None:
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local:8080")
    monkeypatch.setattr(omnisub, "api_key", "omnisub-key")


# ---------------------------------------------------------------------------
# Requirement 4: get_my_requests fallbacks & bilingual quota-exceeded chips
# ---------------------------------------------------------------------------


async def test_get_my_requests_unconfigured_pulsarr(db: Session):
    ctx = _make_ctx(db, locale="en")
    res = await get_my_requests(ctx)
    assert res == {"error": "The request system is not configured on this server."}


async def test_get_my_requests_unlinked_plex_watchlist_fallback(db: Session, monkeypatch):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id=None, with_plex_token=True)

    async def _no_pid(_user, _session, **_kwargs):
        return None

    watchlist_items = [
        {"rating_key": f"rk-{i}", "title": f"Movie {i}", "year": 2024, "media_type": "movie"}
        for i in range(16)
    ]

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        return watchlist_items

    async def _enrich(items):
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _no_pid)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["requests"] == []
    assert len(res["watchlist"]) == 8
    assert res["watchlist_total"] == 16
    assert res["watchlist_truncated"] is True
    assert res["_widgets"][0]["kind"] == "quota_watchlist"
    assert len(res["_widgets"][0]["items"]) == 16
    assert "not yet linked" in res["note"]


async def test_get_my_requests_unlinked_plex_watchlist_error_falls_back_to_note(
    db: Session, monkeypatch
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id=None, with_plex_token=True)

    async def _no_pid(_user, _session, **_kwargs):
        return None

    async def _boom(_token: str):
        raise IntegrationError("plex_discover", "plex.tv down")

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _no_pid)
    monkeypatch.setattr(plex_discover, "get_watchlist", _boom)

    res = await get_my_requests(ctx)
    assert res["requests"] == []
    assert "not yet known to the request system" in res["note"]


@pytest.mark.parametrize(
    "exc",
    [IntegrationError("pulsarr", "pulsarr timeout"), RuntimeError("unexpected boom")],
)
@pytest.mark.parametrize("watchlist_mode", ["empty", "error", "no_token"])
async def test_get_my_requests_pulsarr_requests_error(
    db: Session, monkeypatch, exc, watchlist_mode: str
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(
        db,
        locale="en",
        pulsarr_user_id="7",
        with_plex_token=watchlist_mode != "no_token",
    )

    async def _get_pid(_user, _session, **_kwargs):
        return "7"

    async def _fail_requests(_pid):
        raise exc

    async def _ok_limits(_pid):
        return {}

    async def _get_wl(_token: str):
        if watchlist_mode == "error":
            raise IntegrationError("plex_discover", "plex.tv down")
        return []

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _get_pid)
    monkeypatch.setattr(pulsarr, "get_user_requests", _fail_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _ok_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)

    res = await get_my_requests(ctx)
    assert res["error"] == "The request system is not responding right now."
    assert "pulsarr" in res["degraded"]
    assert "temporarily unavailable" in res["note"].lower()
    assert "_widgets" not in res


@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    "exc",
    [
        IntegrationError("pulsarr", "HTTP 503: token=secret123", status_code=503),
        RuntimeError("unexpected boom"),
    ],
)
@pytest.mark.parametrize("limit_ok", [True, False])
async def test_get_my_requests_linked_requests_error_falls_back_to_plex_watchlist(
    db: Session,
    monkeypatch,
    locale: str,
    exc: Exception,
    limit_ok: bool,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale=locale, pulsarr_user_id="7", with_plex_token=True)

    async def _fail_requests(_pid):
        raise exc

    async def _limits(_pid):
        if limit_ok:
            return {
                "any_exceeded": False,
                "movie_exceeded": False,
                "show_exceeded": False,
                "movie": {"used": 1, "limit": 5, "remaining": 4, "exceeded": False},
                "show": None,
            }
        raise IntegrationError("pulsarr", "HTTP 503: limit endpoint down", status_code=503)

    watchlist_items = [
        {"rating_key": f"rk-{i}", "title": f"Movie {i}", "year": 2024, "media_type": "movie"}
        for i in range(16)
    ]

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        return watchlist_items

    async def _enrich(items):
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(pulsarr, "get_user_requests", _fail_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["requests"] == []
    assert len(res["watchlist"]) == 8
    assert res["watchlist_total"] == 16
    assert res["watchlist_truncated"] is True
    assert res["_widgets"][0]["kind"] == "quota_watchlist"
    assert len(res["_widgets"][0]["items"]) == 16
    if limit_ok:
        assert res["_widgets"][0]["movie_quota"]["used"] == 1
    else:
        assert res["_widgets"][0]["movie_quota"] is None
    assert "pulsarr" in res["degraded"]
    assert "secret123" not in str(res)
    assert "temporarily unavailable" in res["note"].lower()
    assert "circuit_breaker_open" not in res


@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize("limit_ok", [True, False])
async def test_get_my_requests_linked_circuit_breaker_falls_back_to_plex_watchlist(
    db: Session,
    monkeypatch,
    caplog,
    locale: str,
    limit_ok: bool,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale=locale, pulsarr_user_id="7", with_plex_token=True)

    async def _breaker_requests(_pid):
        raise CircuitBreakerOpenError("pulsarr", retry_after=19)

    async def _limits(_pid):
        if limit_ok:
            return {
                "any_exceeded": False,
                "movie_exceeded": False,
                "show_exceeded": False,
                "movie": {"used": 2, "limit": 5, "remaining": 3, "exceeded": False},
                "show": None,
            }
        raise CircuitBreakerOpenError("pulsarr", retry_after=19)

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        return [{"rating_key": "rk-1", "title": "Dune", "year": 2021, "media_type": "movie"}]

    async def _enrich(items):
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(pulsarr, "get_user_requests", _breaker_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await get_my_requests(ctx)

    assert res["requests"] == []
    assert len(res["watchlist"]) == 1
    assert res["_widgets"][0]["kind"] == "quota_watchlist"
    if limit_ok:
        assert res["_widgets"][0]["movie_quota"]["used"] == 2
    else:
        assert res["_widgets"][0]["movie_quota"] is None
    assert res["circuit_breaker_open"] is True
    assert res["retry_after"] == 19
    assert "pulsarr" in res["degraded"]
    assert "19" in res["note"]
    if locale == "el":
        assert "το σύστημα αιτημάτων" in res["note"]
    else:
        assert "the request system" in res["note"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert [r for r in caplog.records if r.levelno == logging.INFO]


@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    "watchlist_mode",
    ["no_token", "empty", "integration_error", "breaker_error"],
)
async def test_get_my_requests_linked_circuit_breaker_reraises_without_watchlist(
    db: Session,
    monkeypatch,
    caplog,
    locale: str,
    watchlist_mode: str,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(
        db,
        locale=locale,
        pulsarr_user_id="7",
        with_plex_token=watchlist_mode != "no_token",
    )

    async def _breaker_requests(_pid):
        raise CircuitBreakerOpenError("pulsarr", retry_after=19)

    async def _breaker_limits(_pid):
        raise CircuitBreakerOpenError("pulsarr", retry_after=19)

    async def _get_wl(_token: str):
        if watchlist_mode == "integration_error":
            raise IntegrationError("plex_discover", "plex.tv down")
        if watchlist_mode == "breaker_error":
            raise CircuitBreakerOpenError("plex-discover", retry_after=9)
        return []

    monkeypatch.setattr(pulsarr, "get_user_requests", _breaker_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _breaker_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)

    with caplog.at_level(logging.INFO, logger="app.agent"):
        with pytest.raises(CircuitBreakerOpenError) as exc_info:
            await get_my_requests(ctx)

    assert exc_info.value.retry_after == 19
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert [r for r in caplog.records if r.levelno == logging.INFO]


async def test_get_my_requests_linked_maintenance_propagates_without_watchlist_fallback(
    db: Session,
    monkeypatch,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)
    watchlist_called = False

    async def _maint_requests(_pid):
        raise ServiceMaintenanceError("pulsarr")

    async def _maint_limits(_pid):
        raise ServiceMaintenanceError("pulsarr")

    async def _get_wl(_token: str):
        nonlocal watchlist_called
        watchlist_called = True
        return [{"rating_key": "rk-1", "title": "Dune", "year": 2021, "media_type": "movie"}]

    monkeypatch.setattr(pulsarr, "get_user_requests", _maint_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _maint_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)

    with pytest.raises(ServiceMaintenanceError):
        await get_my_requests(ctx)

    assert watchlist_called is False


async def test_get_my_requests_limit_error_uses_plex_watchlist_fallback_and_handles_error(
    db: Session, monkeypatch
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)

    async def _get_pid(_user, _session, **_kwargs):
        return "7"

    async def _ok_requests(_pid):
        return [{"title": "Dune", "media_type": "movie", "status": "approved"}]

    async def _fail_limits(_pid):
        raise IntegrationError("pulsarr", "limit endpoint down")

    async def _fail_wl(_token):
        raise IntegrationError("plex_discover", "plex discover down")

    async def _enrich(items):
        return items

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _get_pid)
    monkeypatch.setattr(pulsarr, "get_user_requests", _ok_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _fail_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _fail_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["requests"] == [{"title": "Dune", "media_type": "movie", "status": "approved"}]
    assert res["watchlist"] == []
    assert res["_widgets"][0]["kind"] == "quota_watchlist"


@pytest.mark.parametrize(
    ("locale", "expected_remove_label", "expected_guide_label", "expected_escalate_substr"),
    [
        ("en", "Remove Dune", "Watchlist guide", "Notify Thanos about my request limit."),
        (
            "el",
            "Αφαίρεση «Dune»",
            "Οδηγός Watchlist",
            "Ειδοποίησε τον Thanos για το όριο αιτημάτων μου.",
        ),
    ],
)
async def test_get_my_requests_any_exceeded_bilingual_chips(
    db: Session,
    monkeypatch,
    locale: str,
    expected_remove_label: str,
    expected_guide_label: str,
    expected_escalate_substr: str,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale=locale, pulsarr_user_id="7", with_plex_token=True)

    async def _get_pid(_user, _session, **_kwargs):
        return "7"

    async def _ok_requests(_pid):
        return [{"title": "Dune", "media_type": "movie", "status": "pending"}]

    async def _exceeded_limits(_pid):
        return {
            "any_exceeded": True,
            "movie": {"used": 5, "limit": 5, "remaining": 0, "exceeded": True},
            "watchlist_items": [
                {"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-0"},
                *[
                    {
                        "title": f"Extra {i}",
                        "year": 2023,
                        "media_type": "movie",
                        "rating_key": f"rk-{i}",
                    }
                    for i in range(1, 16)
                ],
            ],
        }

    async def _enrich(items):
        return [
            {
                **it,
                "on_server": it["title"] == "Dune",
                "status": "available" if it["title"] == "Dune" else "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _get_pid)
    monkeypatch.setattr(pulsarr, "get_user_requests", _ok_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _exceeded_limits)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert "reached their request limit" in res["note"]
    assert res["watchlist_total"] == 16
    options = res["_options"]
    labels = [opt["label"] for opt in options]
    prompts = [opt["prompt"] for opt in options]
    assert expected_remove_label in labels
    assert expected_guide_label in labels
    assert any(expected_escalate_substr in p for p in prompts)


async def test_get_my_requests_unlinked_lookup_outage_with_watchlist_fallback(
    db: Session, monkeypatch
):
    """Unlinked user lookup outage returns Plex watchlist + degraded['pulsarr'] without unlinked-user note."""
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id=None, with_plex_token=True)

    async def _fail_find_user(_username, _plex_uuid=None):
        raise IntegrationError("pulsarr", "HTTP 503: service unavailable", status_code=503)

    async def _get_wl(_token: str):
        return [{"rating_key": "rk-1", "title": "Dune", "year": 2021, "media_type": "movie"}]

    async def _enrich(items):
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(pulsarr, "find_user", _fail_find_user)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["requests"] == []
    assert len(res["watchlist"]) == 1
    assert "pulsarr" in res["degraded"]
    assert "503" in res["degraded"]["pulsarr"]
    assert "not yet linked" not in res["note"].lower()
    assert "not yet known" not in res["note"].lower()
    assert "temporarily unavailable" in res["note"].lower()


async def test_get_my_requests_unlinked_lookup_outage_without_watchlist(
    db: Session, monkeypatch
):
    """Unlinked user lookup outage without watchlist returns error + degraded['pulsarr'] without unlinked note."""
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id=None, with_plex_token=False)

    async def _fail_find_user(_username, _plex_uuid=None):
        raise IntegrationError("pulsarr", "HTTP 503: service unavailable", status_code=503)

    monkeypatch.setattr(pulsarr, "find_user", _fail_find_user)

    res = await get_my_requests(ctx)
    assert "error" in res
    assert "pulsarr" in res["degraded"]
    assert "503" in res["degraded"]["pulsarr"]
    assert "not yet linked" not in res.get("note", "").lower()
    assert "not yet known" not in res.get("note", "").lower()


async def test_get_my_requests_unlinked_lookup_maintenance_propagates(
    db: Session, monkeypatch
):
    """Unlinked user lookup during Pulsarr maintenance propagates ServiceMaintenanceError to _dispatch."""
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id=None, with_plex_token=True)

    async def _maint_find_user(_username, _plex_uuid=None):
        raise ServiceMaintenanceError("pulsarr")

    monkeypatch.setattr(pulsarr, "find_user", _maint_find_user)

    with pytest.raises(ServiceMaintenanceError):
        await get_my_requests(ctx)


@pytest.mark.parametrize(
    "exc",
    [
        IntegrationError("pulsarr", "HTTP 503: limit endpoint down", status_code=503),
        ServiceMaintenanceError("pulsarr"),
    ],
)
async def test_get_my_requests_limit_summary_exception_sets_degraded_and_note(
    db: Session, monkeypatch, exc
):
    """Linked user gets requests + degraded['pulsarr'] + degraded note when get_user_limit_summary raises."""
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)

    async def _ok_requests(_pid):
        return [{"title": "Dune", "media_type": "movie", "status": "approved"}]

    async def _fail_limits(_pid):
        raise exc

    async def _ok_wl(_token):
        return [{"rating_key": "rk-1", "title": "Dune", "year": 2021, "media_type": "movie"}]

    async def _enrich(items):
        return items

    monkeypatch.setattr(pulsarr, "get_user_requests", _ok_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _fail_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _ok_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["requests"] == [{"title": "Dune", "media_type": "movie", "status": "approved"}]
    assert "pulsarr" in res["degraded"]
    assert "unavailable" in res["note"].lower()
    assert res["quota"] == {"note": "Quota details are temporarily unavailable."}


async def test_get_my_requests_partial_limit_summary_preserves_quota_and_sets_degraded(
    db: Session, monkeypatch
):
    """Linked user with partial limit_summary failure keeps surviving quota meters and sets degraded['pulsarr']."""
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=False)

    async def _ok_requests(_pid):
        return [{"title": "Dune", "media_type": "movie", "status": "approved"}]

    async def _partial_limits(_pid):
        return {
            "movie": {"used": 2, "limit": 5, "remaining": 3, "exceeded": False, "watchlist_cap_exceeded": False},
            "show": None,
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "pending_items": [],
            "watchlist_items": [],
            "degraded": True,
            "degraded_reason": "HTTP 503: show quota unavailable",
            "failed_subcalls": ["show_quota"],
        }

    async def _enrich(items):
        return items

    monkeypatch.setattr(pulsarr, "get_user_requests", _ok_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _partial_limits)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["quota"]["movie"]["used"] == 2
    assert "pulsarr" in res["degraded"]
    assert "503" in res["degraded"]["pulsarr"]
    assert "incomplete" in res["note"].lower() or "degraded" in res["note"].lower()


# ---------------------------------------------------------------------------
# Requirement 5: _resolve_plex_url_from_hits and check_media fallbacks
# ---------------------------------------------------------------------------


async def test_resolve_plex_url_from_hits_direct_fallback_and_errors(monkeypatch):
    # Unconfigured Plex returns None immediately.
    assert await _resolve_plex_url_from_hits([], "Dune", 2021, "movie") is None

    _enable_plex(monkeypatch, machine_id="machine-xyz")
    assert await _resolve_plex_url_from_hits([], "", 2021, "movie") is None

    # Filters out mismatched title, mismatched type, and year > 1 apart, then matches valid hit.
    hits = [
        {"title": "Other Film", "year": 2021, "media_type": "movie", "rating_key": "1"},
        {"title": "Dune", "year": 2021, "media_type": "show", "rating_key": "2"},
        {"title": "Dune", "year": 1984, "media_type": "movie", "rating_key": "3"},
        {"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "42"},
    ]
    url = await _resolve_plex_url_from_hits(hits, "Dune", 2021, "movie")
    assert url is not None and "42" in url and "machine-xyz" in url

    # Secondary plex.search fallback when initial hits have no match.
    async def _search_hit(title: str, limit: int = 5):
        return [{"title": "Arrival", "year": 2016, "media_type": "movie", "rating_key": "99"}]

    monkeypatch.setattr(plex, "search", _search_hit)
    url2 = await _resolve_plex_url_from_hits([], "Arrival", 2016, "movie")
    assert url2 is not None and "99" in url2

    # Exception during secondary plex.search returns None cleanly.
    async def _search_boom(title: str, limit: int = 5):
        raise IntegrationError("plex", "plex timeout")

    monkeypatch.setattr(plex, "search", _search_boom)
    assert await _resolve_plex_url_from_hits([], "Arrival", 2016, "movie") is None


async def test_check_media_blank_title_and_plex_only_fallback(db: Session, monkeypatch):
    ctx = _make_ctx(db, locale="en")
    assert await check_media(ctx, "   ") == {"error": "No title was provided."}

    _enable_plex(monkeypatch, machine_id="machine-1")

    async def _plex_search(title: str):
        return [{"title": "Home Video", "year": 2020, "media_type": "movie", "rating_key": "777"}]

    monkeypatch.setattr(plex, "search", _plex_search)

    res = await check_media(ctx, "Home Video")
    assert res["found"] is True
    assert res["on_server"] is True
    assert res["in_library"] is True
    assert res["note"] == "Found directly in the Plex library."
    widget = res["_widgets"][0]
    assert widget["kind"] == "media_status"
    assert widget["plex_url"] is not None and "777" in widget["plex_url"]


@pytest.mark.parametrize(
    ("locale", "expected_request_label", "expected_new_label", "expected_escalate_label"),
    [
        ("en", "Request Unknown Film", "What's new on Plex", "Notify Thanos"),
        ("el", "Αίτημα «Unknown Film»", "Τι προστέθηκε πρόσφατα", "Ειδοποίησε τον Thanos"),
    ],
)
async def test_check_media_radarr_and_sonarr_outages_not_found_bilingual_chips(
    db: Session,
    monkeypatch,
    locale: str,
    expected_request_label: str,
    expected_new_label: str,
    expected_escalate_label: str,
):
    _enable_radarr(monkeypatch)
    _enable_sonarr(monkeypatch)
    _enable_plex(monkeypatch)
    ctx = _make_ctx(db, locale=locale)

    async def _radarr_fail(_title):
        raise IntegrationError("radarr", "radarr down")

    async def _sonarr_fail(_title, _season=None):
        raise IntegrationError("sonarr", "sonarr down")

    async def _plex_fail(_title):
        raise IntegrationError("plex", "plex down")

    monkeypatch.setattr(radarr, "describe", _radarr_fail)
    monkeypatch.setattr(sonarr, "describe", _sonarr_fail)
    monkeypatch.setattr(plex, "search", _plex_fail)

    res = await check_media(ctx, "Unknown Film")
    assert res["found"] is False
    assert "the movie manager and the series manager did not respond" in res["note"]
    labels = [opt["label"] for opt in res["_options"]]
    assert expected_request_label in labels
    assert expected_new_label in labels
    assert expected_escalate_label in labels


async def test_check_media_partial_outage_resolves_plex_url_and_metadata(db: Session, monkeypatch):
    _enable_radarr(monkeypatch)
    _enable_sonarr(monkeypatch)
    _enable_plex(monkeypatch, machine_id="machine-partial")
    ctx = _make_ctx(db, locale="en")

    async def _radarr_ok(_title):
        return {
            "title": "Dune",
            "year": 2021,
            "media_type": "movie",
            "available": True,
            "in_library": True,
            "resolution": "4K",
            "alternatives": [{"title": "Dune (1984)", "year": 1984}],
            "tags": [],
        }

    async def _sonarr_fail(_title, _season=None):
        raise IntegrationError("sonarr", "sonarr offline")

    async def _plex_hits(_title):
        return [{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "555"}]

    monkeypatch.setattr(radarr, "describe", _radarr_ok)
    monkeypatch.setattr(sonarr, "describe", _sonarr_fail)
    monkeypatch.setattr(plex, "search", _plex_hits)

    res = await check_media(ctx, "Dune")
    assert res["found"] is True
    assert res["on_server"] is True
    assert res["resolution"] == "4K"
    assert res["alternatives"] == [{"title": "Dune (1984)", "year": 1984}]
    assert res["partial"] == "the series manager did not respond."
    assert res["_widgets"][0]["plex_url"] is not None
    assert "555" in res["_widgets"][0]["plex_url"]


@pytest.mark.parametrize(
    ("locale", "match_via", "expected_requests_label", "expected_guide_label", "expected_prompt_sub"),
    [
        (
            "en",
            "pending",
            "My requests & Watchlist",
            "Watchlist guide",
            "Notify Thanos about my request limit for Dune: Part Two.",
        ),
        (
            "el",
            "watchlist",
            "Αιτήματα & Watchlist",
            "Οδηγός Watchlist",
            "Ειδοποίησε τον Thanos για το όριο αιτημάτων μου (Dune: Part Two).",
        ),
    ],
)
async def test_check_media_held_by_limit_bilingual_chips(
    db: Session,
    monkeypatch,
    locale: str,
    match_via: str,
    expected_requests_label: str,
    expected_guide_label: str,
    expected_prompt_sub: str,
):
    _enable_radarr(monkeypatch)
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale=locale)

    async def _radarr_not_on_server(_title):
        return {
            "title": "Dune: Part Two",
            "year": 2024,
            "media_type": "movie",
            "available": False,
            "in_library": False,
            "tags": [],
        }

    async def _limit_summary(_ctx):
        if match_via == "pending":
            return {
                "pending_items": [{"title": "Dune: Part Two"}],
                "watchlist_items": [],
                "movie": {"exceeded": True},
            }
        return {
            "pending_items": [],
            "watchlist_items": [{"title": "Dune: Part Two"}],
            "movie_exceeded": True,
            "movie": {"exceeded": True},
        }

    monkeypatch.setattr(radarr, "describe", _radarr_not_on_server)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", _limit_summary)

    res = await check_media(ctx, "Dune: Part Two", media_type="movie")
    assert res["found"] is True
    assert res["held_by_limit"] is True
    assert "currently held because their request limit is reached" in res["note"]
    assert res["_widgets"][0]["held_by_limit"] is True

    options = res["_options"]
    labels = [opt["label"] for opt in options]
    prompts = [opt["prompt"] for opt in options]
    assert expected_requests_label in labels
    assert expected_guide_label in labels
    assert any(expected_prompt_sub in p for p in prompts)


# ---------------------------------------------------------------------------
# Requirement 6: get_media_tracks TV lookup, S01E01 sampling, year strip, subs chip
# ---------------------------------------------------------------------------


async def test_get_media_tracks_guards_and_errors(db: Session, monkeypatch):
    ctx = _make_ctx(db, locale="en")
    assert await get_media_tracks(ctx, "Dune") == {
        "error": "Plex is not configured on this server."
    }

    _enable_plex(monkeypatch)
    assert await get_media_tracks(ctx, "  ") == {"error": "No title was provided."}

    async def _search_err(_q: str, limit: int = 8):
        raise IntegrationError("plex", "plex down")

    monkeypatch.setattr(plex, "search", _search_err)
    assert await get_media_tracks(ctx, "Dune") == {"error": "Plex is not responding right now."}

    async def _search_empty(_q: str, limit: int = 8):
        return []

    monkeypatch.setattr(plex, "search", _search_empty)
    not_found_en = await get_media_tracks(ctx, "Missing Movie")
    assert not_found_en["found"] is False
    assert not_found_en["_options"][0]["label"] == "Check Missing Movie"

    ctx_el = _make_ctx(db, locale="el")
    not_found_el = await get_media_tracks(ctx_el, "Missing Movie")
    assert not_found_el["found"] is False
    assert not_found_el["_options"][0]["label"] == "Έλεγχος «Missing Movie»"


async def test_get_media_tracks_year_stripping_and_missing_greek_sub_chip_bilingual(
    db: Session, monkeypatch
):
    _enable_plex(monkeypatch, machine_id="machine-tracks")
    _enable_omnisub(monkeypatch)

    seen_queries: list[str] = []

    async def _search(q: str, limit: int = 8):
        seen_queries.append(q)
        if q == "Dune (2021)":
            return []
        return [{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-dune"}]

    async def _tracks(rk: str):
        assert rk == "rk-dune"
        return {
            "video": {"resolution": "4K", "hdr": True, "dovi": False, "codec": "hevc"},
            "audio": [{"language": "English", "channels": 6, "codec": "eac3"}],
            "subtitles": [{"language": "English", "language_code": "en", "codec": "srt"}],
        }

    monkeypatch.setattr(plex, "search", _search)
    monkeypatch.setattr(plex, "get_media_tracks", _tracks)

    ctx_en = _make_ctx(db, locale="en")
    res_en = await get_media_tracks(ctx_en, "Dune (2021)")
    assert seen_queries == ["Dune (2021)", "Dune"]
    assert res_en["found"] is True
    assert res_en["title"] == "Dune"
    assert res_en["year"] == 2021
    assert res_en["_options"][0]["label"] == "Check Greek subtitles"
    assert res_en["_options"][0]["prompt"] == "Does Dune have Greek subtitles?"

    ctx_el = _make_ctx(db, locale="el")
    res_el = await get_media_tracks(ctx_el, "Dune (2021)")
    assert res_el["found"] is True
    assert res_el["_options"][0]["label"] == "Έλεγχος ελληνικών υποτίτλων"
    assert res_el["_options"][0]["prompt"] == "Έχει ελληνικούς υπότιτλους το «Dune»;"


async def test_get_media_tracks_tv_explicit_episode_paths(db: Session, monkeypatch):
    _enable_plex(monkeypatch, machine_id="machine-tv")
    ctx = _make_ctx(db, locale="en")

    async def _search(_q: str, limit: int = 8):
        return [
            {"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "rk-show"}
        ]

    monkeypatch.setattr(plex, "search", _search)

    # 1. Explicit episode lookup succeeds (media_type inferred as "show" from season/episode).
    async def _ep_ok(rk: str, s: int, eps: list[int]):
        assert (rk, s, eps) == ("rk-show", 2, [3])
        return ["rk-s02e03"]

    async def _tracks_ok(rk: str):
        assert rk == "rk-s02e03"
        return {
            "video": {"resolution": "1080p"},
            "audio": [{"language": "English", "channels": 6}],
            "subtitles": [{"language": "Greek", "language_code": "el"}],
        }

    monkeypatch.setattr(plex, "episode_keys", _ep_ok)
    monkeypatch.setattr(plex, "get_media_tracks", _tracks_ok)

    res = await get_media_tracks(ctx, "Severance", season=2, episode=3)
    assert res["found"] is True
    assert res["media_type"] == "show"
    assert res["season"] == 2
    assert res["episode"] == 3
    assert "_options" not in res  # Greek subtitles present

    # 2. Explicit episode not found in Plex.
    async def _ep_missing(_rk: str, _s: int, _eps: list[int]):
        return []

    monkeypatch.setattr(plex, "episode_keys", _ep_missing)
    res_missing = await get_media_tracks(ctx, "Severance", season=2, episode=99)
    assert res_missing["found"] is False
    assert "S02E99" in res_missing["note"]

    # 3. episode_keys raises IntegrationError.
    async def _ep_err(_rk: str, _s: int, _eps: list[int]):
        raise IntegrationError("plex", "plex episode error")

    monkeypatch.setattr(plex, "episode_keys", _ep_err)
    res_err = await get_media_tracks(ctx, "Severance", season=2, episode=3)
    assert res_err == {"error": "Plex could not load episode details right now."}


async def test_get_media_tracks_tv_auto_s01e01_sampling_and_empty_fallbacks(
    db: Session, monkeypatch
):
    _enable_plex(monkeypatch, machine_id="machine-tv")
    ctx = _make_ctx(db, locale="en")

    async def _search(_q: str, limit: int = 8):
        return [{"title": "Andor", "year": 2022, "media_type": "show", "rating_key": "rk-andor"}]

    monkeypatch.setattr(plex, "search", _search)

    # 1. Auto-samples S01E01 when season/episode omitted.
    async def _sample_ok(rk: str, s: int, eps: list[int]):
        assert (rk, s, eps) == ("rk-andor", 1, [1])
        return ["rk-andor-s01e01"]

    async def _tracks_sample(rk: str):
        assert rk == "rk-andor-s01e01"
        return {
            "video": {"resolution": "4K", "hdr": True},
            "audio": [{"language": "English", "channels": 6}],
            "subtitles": [{"language": "Greek", "language_code": "el"}],
        }

    monkeypatch.setattr(plex, "episode_keys", _sample_ok)
    monkeypatch.setattr(plex, "get_media_tracks", _tracks_sample)

    res = await get_media_tracks(ctx, "Andor", media_type="show")
    assert res["found"] is True
    assert res["season"] == 1
    assert res["episode"] == 1
    assert "Sampled S01E01" in res["note"]

    # 2. Sampling fails with IntegrationError and show-level tracks are empty -> asks for season/episode.
    async def _sample_fail(_rk: str, _s: int, _eps: list[int]):
        raise IntegrationError("plex", "cannot list episodes")

    async def _tracks_empty(_rk: str):
        return {"video": None, "audio": [], "subtitles": []}

    monkeypatch.setattr(plex, "episode_keys", _sample_fail)
    monkeypatch.setattr(plex, "get_media_tracks", _tracks_empty)

    res_empty = await get_media_tracks(ctx, "Andor", media_type="show")
    assert res_empty["found"] is False
    assert "Specify both season and episode" in res_empty["note"]

    # 3. plex.get_media_tracks returns None.
    async def _tracks_none(_rk: str):
        return None

    monkeypatch.setattr(plex, "get_media_tracks", _tracks_none)
    res_none = await get_media_tracks(ctx, "Andor", media_type="show")
    assert res_none["found"] is False
    assert "Could not read media tracks" in res_none["note"]


# ---------------------------------------------------------------------------
# Requirement 7: search_guides cross-locale section-only lookup & execute_contact_owner
# ---------------------------------------------------------------------------


async def test_search_guides_section_only_same_and_cross_locale(db: Session, monkeypatch):
    # 1. Same-locale section-only lookup (EN user requesting EN section heading).
    ctx_en = _make_ctx(db, locale="en")
    res_same = await search_guides(ctx_en, query="", section="Making Greek the default")
    assert len(res_same["guides"]) == 1
    assert res_same["guides"][0]["id"] == "subtitles"
    assert res_same["guides"][0]["locale"] == "en"
    assert "Making Greek the default" in res_same["guides"][0]["content"]

    # 2. Cross-locale 1-to-1 section mapping: EL user passes EN section heading -> maps to EL section.
    ctx_el = _make_ctx(db, locale="el")
    res_cross = await search_guides(ctx_el, query="", section="Making Greek the default")
    assert len(res_cross["guides"]) == 1
    assert res_cross["guides"][0]["id"] == "subtitles"
    assert res_cross["guides"][0]["locale"] == "el"
    assert "Να τους κάνεις να ανοίγουν μόνοι τους" in res_cross["guides"][0]["content"]

    # 3. Cross-locale mismatch in section counts -> falls back to the matched alternate-locale doc.
    el_guide = get_guide("subtitles", "el")
    assert el_guide is not None
    truncated_el = replace(el_guide, sections=el_guide.sections[:-1])

    def _fake_get_guide(guide_id: str, locale: str):
        if guide_id == "subtitles" and locale == "el":
            return truncated_el
        return get_guide(guide_id, locale)

    monkeypatch.setattr("app.guides.get_guide", _fake_get_guide)
    res_mismatch = await search_guides(ctx_el, query="", section="Making Greek the default")
    assert len(res_mismatch["guides"]) == 1
    assert res_mismatch["guides"][0]["locale"] == "en"
    assert "Making Greek the default" in res_mismatch["guides"][0]["content"]


@pytest.mark.parametrize(
    ("locale", "discord_ok", "expected_substr"),
    [
        ("en", True, "Thanos has been notified and will look into it shortly!"),
        ("el", True, "Ο Thanos ενημερώθηκε και θα το κοιτάξει σύντομα!"),
        (
            "en",
            False,
            "Your report has been saved and Thanos will see it. The automatic notification did not go through",
        ),
        (
            "el",
            False,
            "Η αναφορά σου καταγράφηκε και θα την δει ο Thanos. Η αυτόματη ειδοποίηση δεν έφυγε",
        ),
    ],
)
async def test_execute_contact_owner_discord_and_admin_push_resilience(
    db: Session,
    monkeypatch,
    locale: str,
    discord_ok: bool,
    expected_substr: str,
):
    ctx = _make_ctx(db, locale=locale)
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")

    sent_payloads: list[dict] = []

    async def _send_escalation(**kwargs):
        sent_payloads.append(kwargs)
        if not discord_ok:
            raise IntegrationError("discord", "discord webhook 503")

    async def _failing_admin_push(**kwargs):
        raise RuntimeError("push service unreachable")

    monkeypatch.setattr(discord, "send_escalation", _send_escalation)
    monkeypatch.setattr(push, "notify_admins", _failing_admin_push)

    res = await execute_contact_owner(
        ctx,
        {
            "summary": "Playback buffering on 4K stream",
            "severity": "warn",
            "diagnostics": {"stream": "transcode"},
            "transcript": "User reported buffering.",
        },
    )

    assert res["ok"] is True
    assert expected_substr in res["message"]
    assert len(sent_payloads) == 1
    assert sent_payloads[0]["summary"] == "Playback buffering on 4K stream"

    # Escalation must always be persisted in the database even when Discord or admin push fails.
    saved = db.exec(select(Escalation)).all()
    assert len(saved) == 1
    assert saved[0].summary == "Playback buffering on 4K stream"


@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("discord"),
        CircuitBreakerOpenError("discord", retry_after=30),
    ],
)
async def test_execute_contact_owner_transient_discord_errors_log_debug_not_error(
    db: Session,
    monkeypatch,
    caplog: pytest.LogCaptureFixture,
    exc: Exception,
):
    ctx = _make_ctx(db, locale="en")
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")

    async def _send_transient(**kwargs):
        raise exc

    async def _noop_push(**kwargs):
        return 0

    monkeypatch.setattr(discord, "send_escalation", _send_transient)
    monkeypatch.setattr(push, "notify_admins", _noop_push)

    with caplog.at_level(logging.DEBUG, logger="app.agent.handlers"):
        res = await execute_contact_owner(
            ctx,
            {"summary": "Stream stalled during maintenance", "severity": "warn"},
        )

    assert res["ok"] is True
    assert "Your report has been saved" in res["message"]
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)

    saved = db.exec(select(Escalation)).all()
    assert len(saved) == 1
    assert saved[0].summary == "Stream stalled during maintenance"


async def test_execute_contact_owner_non_transient_discord_error_logs_sanitized_error(
    db: Session,
    monkeypatch,
    caplog: pytest.LogCaptureFixture,
):
    ctx = _make_ctx(db, locale="en")
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")

    async def _send_error(**kwargs):
        raise IntegrationError(
            "discord",
            "HTTP 500 from https://discord.com/api/webhooks/999?token=topsecret_token",
            status_code=500,
        )

    async def _noop_push(**kwargs):
        return 0

    monkeypatch.setattr(discord, "send_escalation", _send_error)
    monkeypatch.setattr(push, "notify_admins", _noop_push)

    with caplog.at_level(logging.DEBUG, logger="app.agent.handlers"):
        res = await execute_contact_owner(
            ctx,
            {"summary": "Discord webhook returned 500", "severity": "problem"},
        )

    assert res["ok"] is True
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert "topsecret_token" not in errors[0].message

    saved = db.exec(select(Escalation)).all()
    assert len(saved) == 1
    assert saved[0].summary == "Discord webhook returned 500"


@pytest.mark.parametrize(
    ("locale", "expected_request_label", "expected_new_label", "expected_owner_label"),
    [
        ("en", "Request Lost Film", "What's new on Plex", "Notify Thanos"),
        ("el", "Αίτημα «Lost Film»", "Τι προστέθηκε πρόσφατα", "Ειδοποίησε τον Thanos"),
    ],
)
async def test_check_media_restricted_user_omits_request_chip_and_hint(
    db: Session,
    locale: str,
    expected_request_label: str,
    expected_new_label: str,
    expected_owner_label: str,
):
    ctx = _make_ctx(db, locale=locale, can_request=False)
    res = await check_media(ctx, "Lost Film")
    assert res["found"] is False
    labels = [opt["label"] for opt in res["_options"]]
    assert expected_request_label not in labels
    assert labels == [expected_new_label, expected_owner_label]
    assert "offer to request" not in res["note"].lower()
    assert "Thanos" in res["note"]


@pytest.mark.parametrize(
    ("locale", "expected_check_label", "expected_requests_label"),
    [
        ("en", "Check Severance", "My requests"),
        ("el", "Έλεγχος «Severance»", "Τα αιτήματά μου"),
    ],
)
async def test_get_download_status_missing_query_gates_my_requests_chip(
    db: Session,
    monkeypatch,
    locale: str,
    expected_check_label: str,
    expected_requests_label: str,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.local:8080")

    async def _empty_telemetry(_user):
        return {
            "available": True,
            "downloads": [],
            "degraded": [],
            "total_download_speed": "0 B/s",
            "has_live_speed": True,
        }

    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        _empty_telemetry,
    )
    ctx = _make_ctx(db, locale=locale)

    res_no_pulsarr = await get_download_status(ctx, query="Severance")
    assert res_no_pulsarr["found"] is False
    assert [opt["label"] for opt in res_no_pulsarr["_options"]] == [expected_check_label]

    _enable_pulsarr(monkeypatch)
    res_with_pulsarr = await get_download_status(ctx, query="Severance")
    assert res_with_pulsarr["found"] is False
    assert [opt["label"] for opt in res_with_pulsarr["_options"]] == [
        expected_check_label,
        expected_requests_label,
    ]


# ---------------------------------------------------------------------------
# Consolidated Plex watchlist fallback (_resolve_quota_watchlist)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("fallback_mode", ["success", "breaker", "integration_error"])
async def test_prepare_download_media_limited_plex_watchlist_fallback(
    db: Session,
    monkeypatch,
    caplog,
    fallback_mode: str,
):
    _enable_radarr(monkeypatch)
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)
    enrich_called = False

    async def _lookup(_title: str):
        return [{"title": "Future Film", "year": 2025, "tmdbId": 8888}]

    async def _not_in_library(_ext_id):
        return None

    async def _limited_summary(_ctx):
        return {
            "any_exceeded": True,
            "movie_exceeded": True,
            "show_exceeded": False,
            "movie": {"used": 3, "limit": 3, "remaining": 0, "exceeded": True},
            "show": None,
            "watchlist_items": [],
        }

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        if fallback_mode == "breaker":
            raise CircuitBreakerOpenError("plex-discover", retry_after=15)
        if fallback_mode == "integration_error":
            raise IntegrationError("plex-discover", "plex.tv down")
        return [{"rating_key": "rk-old", "title": "Old Film", "year": 2022, "media_type": "movie"}]

    async def _enrich(items):
        nonlocal enrich_called
        enrich_called = True
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(radarr, "lookup", _lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", _not_in_library)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", _limited_summary)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await handlers.prepare_download_media(ctx, title="Future Film", media_type="movie")

    assert res["ok"] is False
    assert res["blocked_by_limit"] is True
    widget = res["_widgets"][0]
    assert widget["kind"] == "quota_watchlist"
    assert widget["limited"] is True
    assert widget["media_type_limited"] == "movie"
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    if fallback_mode == "success":
        assert enrich_called is True
        assert [it["title"] for it in widget["items"]] == ["Old Film"]
    elif fallback_mode == "breaker":
        assert enrich_called is False
        assert widget["items"] == []
        info_msgs = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO]
        assert any("Plex watchlist fallback skipped" in msg for msg in info_msgs)
    else:
        assert enrich_called is False
        assert widget["items"] == []


async def test_prepare_download_media_limited_preserves_lazy_token_decryption(
    db: Session,
    monkeypatch,
):
    _enable_radarr(monkeypatch)
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)
    token_called = False

    def _fail_token():
        nonlocal token_called
        token_called = True
        raise AssertionError("plex_token() should not be decrypted when watchlist_items exist")

    async def _lookup(_title: str):
        return [{"title": "Future Film", "year": 2025, "tmdbId": 8888}]

    async def _not_in_library(_ext_id):
        return None

    async def _limited_summary(_ctx):
        return {
            "any_exceeded": True,
            "movie_exceeded": True,
            "show_exceeded": False,
            "movie": {"used": 3, "limit": 3, "remaining": 0, "exceeded": True},
            "show": None,
            "watchlist_items": [
                {"rating_key": "rk-1", "title": "Existing Item", "year": 2023, "media_type": "movie"}
            ],
        }

    async def _enrich(items):
        return [
            {
                **it,
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(ctx, "plex_token", _fail_token)
    monkeypatch.setattr(radarr, "lookup", _lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", _not_in_library)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", _limited_summary)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await handlers.prepare_download_media(ctx, title="Future Film", media_type="movie")
    assert token_called is False
    assert res["blocked_by_limit"] is True
    assert [it["title"] for it in res["_widgets"][0]["items"]] == ["Existing Item"]


@pytest.mark.parametrize("fallback_mode", ["success", "breaker", "integration_error"])
async def test_prepare_request_media_limited_plex_watchlist_fallback(
    db: Session,
    monkeypatch,
    caplog,
    fallback_mode: str,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)
    enrich_called = False

    async def _search(_query: str, token: str, media_type: str | None = None):
        assert token == "plex-token-secret"
        return [
            {
                "title": "Future Film",
                "year": 2025,
                "media_type": media_type or "movie",
                "rating_key": "rk-fut",
            }
        ]

    async def _limited_summary(_ctx):
        return {
            "any_exceeded": True,
            "movie_exceeded": True,
            "show_exceeded": False,
            "movie": {"used": 3, "limit": 3, "remaining": 0, "exceeded": True},
            "show": None,
            "watchlist_items": [],
        }

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        if fallback_mode == "breaker":
            raise CircuitBreakerOpenError("plex-discover", retry_after=12)
        if fallback_mode == "integration_error":
            raise IntegrationError("plex-discover", "plex.tv down")
        return [{"rating_key": "rk-old", "title": "Old Film", "year": 2022, "media_type": "movie"}]

    async def _enrich(items):
        nonlocal enrich_called
        enrich_called = True
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(plex_discover, "search", _search)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", _limited_summary)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await handlers.prepare_request_media(ctx, title="Future Film", media_type="movie")

    assert res["confirmation"]["quota_warning"]["exceeded"] is True
    widget = res["_widgets"][0]
    assert widget["kind"] == "quota_watchlist"
    assert widget["limited"] is True
    assert widget["media_type_limited"] == "movie"
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    if fallback_mode == "success":
        assert enrich_called is True
        assert [it["title"] for it in widget["items"]] == ["Old Film"]
    elif fallback_mode == "breaker":
        assert enrich_called is False
        assert widget["items"] == []
        info_msgs = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO]
        assert any("Plex watchlist fallback skipped" in msg for msg in info_msgs)
    else:
        assert enrich_called is False
        assert widget["items"] == []


async def test_get_my_requests_watchlist_fallback_propagates_telemetry_state(
    db: Session,
    monkeypatch,
):
    _enable_pulsarr(monkeypatch)
    ctx = _make_ctx(db, locale="en", pulsarr_user_id="7", with_plex_token=True)

    async def _get_pid(_user, _session, **_kwargs):
        return "7"

    async def _ok_requests(_pid):
        return [{"title": "Dune", "media_type": "movie", "status": "approved"}]

    async def _empty_wl_limits(_pid):
        return {
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "movie": {"used": 1, "limit": 5, "remaining": 4, "exceeded": False},
            "show": None,
            "watchlist_items": [],
        }

    async def _get_wl(token: str):
        assert token == "plex-token-secret"
        return [{"rating_key": "rk-1", "title": "Dune", "year": 2021, "media_type": "movie"}]

    async def _enrich(items, *, user=None, telemetry_state=None):
        assert user is ctx.user
        assert telemetry_state is not None
        telemetry_state["unavailable"] = True
        telemetry_state["reason"] = "qBittorrent offline"
        telemetry_state["degraded"] = {"qbittorrent": "qBittorrent offline"}
        return [
            {
                "title": it["title"],
                "year": it["year"],
                "media_type": it["media_type"],
                "rating_key": it["rating_key"],
                "on_server": False,
                "status": "watchlisted",
            }
            for it in items
        ]

    monkeypatch.setattr(handlers, "ensure_pulsarr_user_id", _get_pid)
    monkeypatch.setattr(pulsarr, "get_user_requests", _ok_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", _empty_wl_limits)
    monkeypatch.setattr(plex_discover, "get_watchlist", _get_wl)
    monkeypatch.setattr(handlers, "_enrich_watchlist_items", _enrich)

    res = await get_my_requests(ctx)
    assert res["degraded"]["qbittorrent"] == "qBittorrent offline"
    assert "Live download telemetry is temporarily unavailable" in res["note"]
    assert [it["title"] for it in res["_widgets"][0]["items"]] == ["Dune"]

