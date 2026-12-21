"""Contract tests for structured error/reason codes, sanitized responses, and bilingual status copy."""

from __future__ import annotations

import logging
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.agent.handlers import ToolContext, _download_widget_item, check_media
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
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
    "qBittorrent",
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


def test_cancel_request_errors_return_structured_codes_without_leaks(
    client: TestClient, viewer: User, owner: User, db, monkeypatch
):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def not_complete(**kwargs):
        return False

    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", not_complete)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    # 1. cancel_forbidden (403) on another user's audit request
    other_audit = RequestAudit(
        user_id=owner.id,
        media_type="movie",
        title="Interstellar",
        external_id="rk-interstellar",
        backend="pulsarr",
        result="submitted",
    )
    db.add(other_audit)
    db.commit()
    db.refresh(other_audit)

    resp_forbidden_audit = client.post(f"/api/requests/{other_audit.id}/cancel")
    assert resp_forbidden_audit.status_code == 403
    body_forbidden_audit = resp_forbidden_audit.json()
    assert body_forbidden_audit["error_code"] == "cancel_forbidden"
    _assert_no_leaks(body_forbidden_audit["detail"])

    # 2. request_already_completed (400) on approved/completed audit
    completed_audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Arrival",
        external_id="rk-arrival",
        backend="pulsarr",
        result="approved",
    )
    db.add(completed_audit)
    db.commit()
    db.refresh(completed_audit)

    resp_completed = client.post(f"/api/requests/{completed_audit.id}/cancel")
    assert resp_completed.status_code == 400
    body_completed = resp_completed.json()
    assert body_completed["error_code"] == "request_already_completed"
    _assert_no_leaks(body_completed["detail"])

    # 3. request_already_completed (400) when media is complete on server
    server_complete_audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Blade Runner 2049",
        external_id="rk-br2049",
        backend="pulsarr",
        result="submitted",
    )
    db.add(server_complete_audit)
    db.commit()
    db.refresh(server_complete_audit)

    async def already_complete(**kwargs):
        return True

    monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", already_complete)
    resp_server_complete = client.post(f"/api/requests/{server_complete_audit.id}/cancel")
    assert resp_server_complete.status_code == 400
    body_server_complete = resp_server_complete.json()
    assert body_server_complete["error_code"] == "request_already_completed"
    _assert_no_leaks(body_server_complete["detail"])

    # 4. cancel_forbidden (403) on another user's Radarr queue download
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    async def empty_tags(username):
        return {1}

    async def radarr_queue_other():
        return [{"id": 10, "downloadId": "hash-radarr", "movie": {"title": "Other Movie", "tags": [99]}}]

    monkeypatch.setattr(radarr, "get_user_tag_ids", empty_tags)
    monkeypatch.setattr(radarr, "get_queue", radarr_queue_other)

    resp_radarr_forbidden = client.post("/api/requests/dl-hash-radarr/cancel")
    assert resp_radarr_forbidden.status_code == 403
    body_radarr_forbidden = resp_radarr_forbidden.json()
    assert body_radarr_forbidden["error_code"] == "cancel_forbidden"
    _assert_no_leaks(body_radarr_forbidden["detail"])
    monkeypatch.setattr(radarr, "base_url", None)

    # 5. cancel_forbidden (403) on another user's Sonarr queue download
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")

    async def sonarr_queue_other():
        return [{"id": 20, "downloadId": "hash-sonarr", "series": {"title": "Other Show", "tags": [99]}}]

    monkeypatch.setattr(sonarr, "get_user_tag_ids", empty_tags)
    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue_other)

    resp_sonarr_forbidden = client.post("/api/requests/dl-hash-sonarr/cancel")
    assert resp_sonarr_forbidden.status_code == 403
    body_sonarr_forbidden = resp_sonarr_forbidden.json()
    assert body_sonarr_forbidden["error_code"] == "cancel_forbidden"
    _assert_no_leaks(body_sonarr_forbidden["detail"])
    monkeypatch.setattr(sonarr, "base_url", None)

    # 6. download_cancel_failed (502) without qBittorrent leak when delete_torrent returns False
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "secret")

    async def owned_dl_telemetry(user):
        return {"downloads": [{"hash": "hash-fail", "clean_title": "Dune"}]}

    async def fail_delete(dl_hash, delete_files=True):
        return False

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", owned_dl_telemetry)
    monkeypatch.setattr(qbittorrent, "delete_torrent", fail_delete)

    resp_dl_fail = client.post("/api/requests/dl-hash-fail/cancel")
    assert resp_dl_fail.status_code == 502
    body_dl_fail = resp_dl_fail.json()
    assert body_dl_fail["error_code"] == "download_cancel_failed"
    _assert_no_leaks(body_dl_fail["detail"])
    assert "qbittorrent" not in body_dl_fail["detail"].lower()

    # 7. cancel_forbidden (403) on another user's direct qBittorrent torrent
    async def other_torrents(hashes=None):
        return [{"hash": "hash-other"}]

    monkeypatch.setattr(qbittorrent, "get_torrents", other_torrents)
    resp_qbit_forbidden = client.post("/api/requests/dl-hash-other/cancel")
    assert resp_qbit_forbidden.status_code == 403
    body_qbit_forbidden = resp_qbit_forbidden.json()
    assert body_qbit_forbidden["error_code"] == "cancel_forbidden"
    _assert_no_leaks(body_qbit_forbidden["detail"])

    # 8. request_not_found (404) on missing dl-<hash> and unknown request_id
    async def no_torrents(hashes=None):
        return []

    monkeypatch.setattr(qbittorrent, "get_torrents", no_torrents)
    resp_dl_missing = client.post("/api/requests/dl-nonexistent/cancel")
    assert resp_dl_missing.status_code == 404
    body_dl_missing = resp_dl_missing.json()
    assert body_dl_missing["error_code"] == "request_not_found"
    _assert_no_leaks(body_dl_missing["detail"])

    resp_req_missing = client.post("/api/requests/999999/cancel")
    assert resp_req_missing.status_code == 404
    body_req_missing = resp_req_missing.json()
    assert body_req_missing["error_code"] == "request_not_found"
    _assert_no_leaks(body_req_missing["detail"])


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


def test_greek_i18n_disambiguates_queued_held_stalled_and_has_new_item_statuses():
    i18n_path = Path(__file__).resolve().parents[2] / "frontend" / "src" / "i18n.ts"
    content = i18n_path.read_text(encoding="utf-8")

    # Split into EN and EL sections
    el_idx = content.index("const el: typeof en = {")
    en_part = content[:el_idx]
    el_part = content[el_idx:]

    # Queued, held, and stalled keys in Greek must never reuse "Σε αναμονή"
    assert 'stateStalled: "Σε αναμονή"' not in el_part
    assert 'statusHeld: "Σε αναμονή' not in el_part
    assert 'heldTag: "Σε αναμονή' not in el_part
    assert 'watchlist: "Watchlist / Σε αναμονή"' not in el_part
    assert 'queued: "Στην ουρά"' in el_part

    # Pending/held/stalled/queued must be distinct
    stalled_match = re.search(r'stateStalled:\s*"([^"]+)"', el_part)
    held_match = re.search(r'heldTag:\s*"([^"]+)"', el_part)
    queued_match = re.search(r'stateQueued:\s*"([^"]+)"', el_part)
    assert stalled_match and held_match and queued_match
    assert len({stalled_match.group(1), held_match.group(1), queued_match.group(1)}) == 3

    # Both EN and EL must include canonical and Pulsarr-alias keys in chat.widgets.itemStatus
    required_item_statuses = (
        "stuck",
        "watchlist_cap",
        "watchlist",
        "synced",
        "completed",
        "approved",
        "rejected",
    )
    for section_name, section in (("en", en_part), ("el", el_part)):
        m = re.search(r"itemStatus:\s*\{([^}]+)\}", section)
        assert m, f"Missing itemStatus block in {section_name}"
        block = m.group(1)
        for key in required_item_statuses:
            assert f"{key}:" in block, f"Missing {key} in {section_name}.chat.widgets.itemStatus"
        if section_name == "el":
            assert "Σε αναμονή" not in block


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


def test_cancel_direct_qbit_download_maps_maintenance_and_breaker_to_503(
    client: TestClient,
    viewer: User,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "secret")

    async def owned_dl_telemetry(_user):
        return {"downloads": [{"hash": "hash-maint", "clean_title": "Dune"}]}

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", owned_dl_telemetry)

    maint_err = ServiceMaintenanceError("qbittorrent")

    async def fail_maint(*args, **kwargs):
        raise maint_err

    monkeypatch.setattr(qbittorrent, "request_qb", fail_maint)

    with caplog.at_level(logging.WARNING):
        resp_maint = client.post("/api/requests/dl-hash-maint/cancel")
    assert resp_maint.status_code == 503
    body_maint = resp_maint.json()
    assert body_maint["error_code"] == "service_in_maintenance"
    assert body_maint["detail"] == maint_err.public_message
    assert "retry-after" not in {k.lower() for k in resp_maint.headers}
    assert not [
        r
        for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.integrations.qbittorrent", "app.routers.requests"}
    ]

    caplog.clear()
    cb_err = CircuitBreakerOpenError("qbittorrent", retry_after=37)

    async def fail_cb(*args, **kwargs):
        raise cb_err

    monkeypatch.setattr(qbittorrent, "request_qb", fail_cb)

    with caplog.at_level(logging.WARNING):
        resp_cb = client.post("/api/requests/dl-hash-maint/cancel")
    assert resp_cb.status_code == 503
    body_cb = resp_cb.json()
    assert body_cb["error_code"] == "service_temporarily_unavailable"
    assert body_cb["detail"] == cb_err.public_message
    assert resp_cb.headers.get("Retry-After") == "37"
    assert not [
        r
        for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.integrations.qbittorrent", "app.routers.requests"}
    ]

