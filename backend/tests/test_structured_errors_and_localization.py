"""Contract tests for structured error/reason codes, sanitized responses, and bilingual status copy."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.agent.handlers import ToolContext, _download_widget_item, check_media
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.maintainerr import maintainerr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, User
from app.security import COOKIE_NAME, encrypt_token, issue_session

FORBIDDEN_LEAKS = (
    "Radarr",
    "Sonarr",
    "Maintainerr",
    "secret-internal-trace",
    "Errno 111",
    "Connection refused",
)


def _assert_no_leaks(text: str) -> None:
    for forbidden in FORBIDDEN_LEAKS:
        assert forbidden not in text, f"Response leaked forbidden string {forbidden!r}: {text!r}"


def test_rescue_errors_return_structured_codes_without_leaks(
    client: TestClient, viewer: User, monkeypatch
):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    # 1. Maintainerr unconfigured -> 503 + structured error_code, no "Maintainerr"
    monkeypatch.setattr(maintainerr, "base_url", None)
    resp = client.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "101", "collection_id": 5, "title": "Dune"},
    )
    assert resp.status_code == 503
    body = resp.json()
    assert body["error_code"] == "cleanup_service_not_configured"
    _assert_no_leaks(body["detail"])

    # 2. Maintainerr upstream failure -> 502 + structured error_code, no raw str(exc)
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")

    async def broken_rescue(media_server_id, collection_id):
        raise IntegrationError("maintainerr", "secret-internal-trace: Errno 111 Connection refused")

    monkeypatch.setattr(maintainerr, "rescue_item", broken_rescue)
    resp = client.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "101", "collection_id": 5, "title": "Dune"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "rescue_failed"
    _assert_no_leaks(body["detail"])


def test_watchlist_remove_and_cancel_errors_return_structured_codes_without_leaks(
    client: TestClient, viewer: User, db, monkeypatch
):
    viewer.plex_token_encrypted = encrypt_token("valid-plex-token")
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def broken_remove(rk, token):
        raise RuntimeError("secret-internal-trace: Connection refused")

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", broken_remove)

    resp = client.post(
        "/api/requests/watchlist/remove",
        json={"rating_key": "rk-123", "title": "Dune"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "watchlist_remove_failed"
    _assert_no_leaks(body["detail"])

    resp_cancel = client.post("/api/requests/wl-rk-123/cancel")
    assert resp_cancel.status_code == 502
    body_cancel = resp_cancel.json()
    assert body_cancel["error_code"] == "watchlist_remove_failed"
    _assert_no_leaks(body_cancel["detail"])


def test_create_request_returns_reason_code_and_sanitized_errors(
    client: TestClient, viewer: User, db, monkeypatch
):
    viewer.plex_token_encrypted = encrypt_token("valid-plex-token")
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def ok_add(rk, token):
        return True

    async def not_avail(**kwargs):
        return False

    monkeypatch.setattr(plex_discover, "add_to_watchlist", ok_add)
    monkeypatch.setattr("app.routers.requests.is_media_available_on_server", not_avail)
    monkeypatch.setattr(pulsarr, "base_url", None)

    resp = client.post(
        "/api/requests/create",
        json={"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["reason_code"] == "watchlist_submitted"
    assert body["message_key"] == "requests.reasons.watchlist_submitted"
    assert body["message"] == "Request submitted to Plex Watchlist"
    assert body["quota_exceeded"] is False

    async def broken_add(rk, token):
        raise IntegrationError("plex_discover", "secret-internal-trace: Errno 111")

    monkeypatch.setattr(plex_discover, "add_to_watchlist", broken_add)
    resp_err = client.post(
        "/api/requests/create",
        json={"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert resp_err.status_code == 502
    err_body = resp_err.json()
    assert err_body["error_code"] == "watchlist_add_failed"
    _assert_no_leaks(err_body["detail"])


def test_auto_search_errors_and_success_return_structured_codes_without_leaks(
    client: TestClient, viewer: User, monkeypatch
):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "key")

    async def broken_movie(term, **kwargs):
        raise IntegrationError("radarr", "secret-internal-trace: Radarr Errno 111 Connection refused")

    monkeypatch.setattr(radarr, "add_or_search_movie", broken_movie)
    resp = client.post(
        "/api/requests/auto-search",
        json={"title": "Dune", "media_type": "movie"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "auto_search_failed"
    _assert_no_leaks(body["detail"])

    async def ok_movie(term, **kwargs):
        return {
            "ok": True,
            "status": "searched_existing",
            "reason_code": "search_dispatched",
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 77,
            "title": "Dune",
            "year": 2021,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "MoviesSearch"},
            "message": "Movie 'Dune' is already in the library. Initiated search.",
        }

    monkeypatch.setattr(radarr, "add_or_search_movie", ok_movie)
    resp_ok = client.post(
        "/api/requests/auto-search",
        json={"title": "Dune", "media_type": "movie"},
    )
    assert resp_ok.status_code == 200
    ok_body = resp_ok.json()
    assert ok_body["ok"] is True
    assert ok_body["reason_code"] == "search_dispatched"
    assert ok_body["message_key"] == "requests.reasons.search_dispatched"
    assert ok_body["error_code"] is None
    _assert_no_leaks(ok_body["message"])


def test_cancel_request_returns_message_key_and_backwards_compatible_message(
    client: TestClient, viewer: User, db, monkeypatch
):
    viewer.plex_token_encrypted = encrypt_token("valid-plex-token")
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def ok_remove(rk, token):
        return True

    async def not_avail(**kwargs):
        return False

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", ok_remove)
    monkeypatch.setattr("app.routers.requests.is_media_available_on_server", not_avail)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)

    audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Dune",
        external_id="rk-dune-cancel",
        backend="pulsarr",
        result="submitted",
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    resp = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["status"] == "cancelled"
    assert body["message_key"] == "requests.cancelSuccess"
    assert body["message"] == "Request cancelled."

    resp_again = client.post(f"/api/requests/{audit.id}/cancel")
    assert resp_again.status_code == 200
    body_again = resp_again.json()
    assert body_again["ok"] is True
    assert body_again["status"] == "cancelled"
    assert body_again["message_key"] == "requests.alreadyCancelled"
    assert body_again["message"] == "Already cancelled"


@pytest.mark.asyncio
async def test_widgets_include_stuck_reason_and_omit_unknown_eta(viewer: User, db, monkeypatch):
    # DownloadsWidget item normalizes "unknown" ETA to None and preserves stuck_reason
    dl_item = _download_widget_item(
        {
            "title": "Dune",
            "progress": 42.0,
            "download_speed_human": "0 B/s",
            "eta_human": "unknown",
            "state": "stalled",
            "stuck": True,
            "stuck_reason": "no_seeds",
            "stuck_message": "Nobody is sharing this file right now.",
            "needs_owner": True,
        }
    )
    assert dl_item["eta"] is None
    assert dl_item["stuck_reason"] == "no_seeds"

    # MediaStatusWidget includes stuck_reason and normalizes "unknown" ETA to None
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)
    monkeypatch.setattr(pulsarr, "base_url", None)

    async def fake_describe(term):
        return {
            "title": "Dune",
            "year": 2021,
            "media_type": "movie",
            "in_library": True,
            "has_file": False,
            "download": {
                "status": "stalled",
                "progress_percent": 55.0,
                "download_speed": "0 B/s",
                "eta": "unknown",
                "stuck": True,
                "stuck_reason": "no_seeds",
                "stuck_explanation": "Nobody is sharing this file right now.",
                "needs_owner": True,
            },
        }

    monkeypatch.setattr(radarr, "describe", fake_describe)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr("app.integrations.downloads.user_can_see_media_download", lambda *a, **kw: _async_true())

    viewer.locale = "el"
    ctx = ToolContext(user=viewer, session=db)
    result = await check_media(ctx, title="Dune", media_type="movie")
    widgets = result.get("_widgets") or []
    media_widget = next(w for w in widgets if w.get("kind") == "media_status")
    assert media_widget["downloading"]["stuck_reason"] == "no_seeds"
    assert media_widget["downloading"]["eta"] is None


async def _async_none():
    return None


async def _async_true():
    return True


def _load_locale_bundle(locales_root: Path, lang: str) -> dict:
    def _deep_merge(dst: dict, src: dict) -> dict:
        for key, value in src.items():
            if isinstance(value, dict) and isinstance(dst.get(key), dict):
                _deep_merge(dst[key], value)
            else:
                dst[key] = value
        return dst

    lang_dir = locales_root / lang
    json_files = sorted(lang_dir.glob("*.json"))
    assert json_files, f"No locale JSON files found in {lang_dir}"
    merged: dict = {}
    for path in json_files:
        _deep_merge(merged, json.loads(path.read_text(encoding="utf-8")))
    return merged


def test_greek_i18n_disambiguates_queued_held_stalled_and_has_new_item_statuses():
    locales_root = Path(__file__).resolve().parents[2] / "frontend" / "src" / "locales"
    en = _load_locale_bundle(locales_root, "en")
    el = _load_locale_bundle(locales_root, "el")

    # Queued, held, and stalled keys in Greek must never reuse "Σε αναμονή"
    assert el["status"]["stateStalled"] != "Σε αναμονή"
    assert not el["chat"]["widgets"]["statusHeld"].startswith("Σε αναμονή")
    assert not el["requests"]["heldTag"].startswith("Σε αναμονή")
    assert el["requests"]["tabs"]["watchlist"] != "Watchlist / Σε αναμονή"
    assert el["chat"]["widgets"]["itemStatus"]["queued"] == "Στην ουρά"
    assert el["requests"]["tabs"]["queued"] == "Στην ουρά"
    assert el["requests"]["status"]["queued"] == "Στην ουρά"

    # Pending/held/stalled/queued must be distinct
    stalled = el["status"]["stateStalled"]
    held = el["requests"]["heldTag"]
    queued = el["status"]["stateQueued"]
    assert stalled and held and queued
    assert len({stalled, held, queued}) == 3

    # Both EN and EL must include stuck and watchlist_cap in chat.widgets.itemStatus
    for section_name, section in (("en", en), ("el", el)):
        item_status = section.get("chat", {}).get("widgets", {}).get("itemStatus")
        assert isinstance(item_status, dict), f"Missing itemStatus block in {section_name}"
        assert "stuck" in item_status, f"Missing stuck in {section_name}.chat.widgets.itemStatus"
        assert "watchlist_cap" in item_status, f"Missing watchlist_cap in {section_name}.chat.widgets.itemStatus"


def test_admin_routes_return_structured_error_codes_and_preserve_detail(
    as_owner: TestClient, monkeypatch
):
    # Escalation 404
    r_esc = as_owner.patch("/api/admin/escalations/999999", json={"status": "resolved"})
    assert r_esc.status_code == 404
    assert r_esc.json()["error_code"] == "escalation_not_found"
    assert r_esc.json()["detail"] == "Escalation not found"

    # User 404
    r_usr = as_owner.patch("/api/admin/users/999999", json={"can_request": False})
    assert r_usr.status_code == 404
    assert r_usr.json()["error_code"] == "user_not_found"
    assert r_usr.json()["detail"] == "User not found"

    # Unknown integration test & maintenance toggle 404
    r_test = as_owner.post("/api/admin/integrations/doesnotexist/test")
    assert r_test.status_code == 404
    assert r_test.json()["error_code"] == "unknown_integration"
    assert "doesnotexist" in r_test.json()["detail"]

    r_maint = as_owner.patch("/api/admin/integrations/doesnotexist", json={"maintenance": True})
    assert r_maint.status_code == 404
    assert r_maint.json()["error_code"] == "unknown_integration"

    # Invite validation errors
    r_inv_id = as_owner.post(
        "/api/admin/users/invite",
        json={"identifier": "", "send_plex_invite": True, "send_welcome_email": False},
    )
    assert r_inv_id.status_code == 400
    assert r_inv_id.json()["error_code"] == "invite_identifier_required"
    assert r_inv_id.json()["detail"] == "Plex username or email is required."

    r_inv_act = as_owner.post(
        "/api/admin/users/invite",
        json={"identifier": "friend", "send_plex_invite": False, "send_welcome_email": False},
    )
    assert r_inv_act.status_code == 400
    assert r_inv_act.json()["error_code"] == "invite_action_required"

    r_inv_email = as_owner.post(
        "/api/admin/users/invite",
        json={"identifier": "not-an-email", "send_plex_invite": False, "send_welcome_email": True},
    )
    assert r_inv_email.status_code == 400
    assert r_inv_email.json()["error_code"] == "invite_email_required"

    # Approval when Pulsarr is unconfigured
    monkeypatch.setattr(pulsarr, "base_url", None)
    r_appr = as_owner.post("/api/admin/approvals/req-1/approve")
    assert r_appr.status_code == 400
    assert r_appr.json()["error_code"] == "pulsarr_not_configured"
    assert r_appr.json()["detail"] == "Pulsarr is not configured"

    # Download remediation when qBittorrent / Arr are unconfigured
    monkeypatch.setattr(qbittorrent, "base_url", None)
    r_qb = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "resume_torrent", "torrent_hash": "abc123"},
    )
    assert r_qb.status_code == 503
    assert r_qb.json()["error_code"] == "qbittorrent_not_configured"

    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    r_arr = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "blocklist_and_research", "queue_id": 1, "media_type": "movie"},
    )
    assert r_arr.status_code == 503
    assert r_arr.json()["error_code"] == "arr_not_configured"

    # Revert missing mutation
    r_rev = as_owner.post("/api/admin/shared-mutations/999999/revert")
    assert r_rev.status_code == 404
    assert r_rev.json()["error_code"] == "mutation_not_found"
    assert r_rev.json()["detail"] == "Mutation audit record not found"
