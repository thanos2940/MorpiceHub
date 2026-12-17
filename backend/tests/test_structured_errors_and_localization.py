"""Contract tests for structured error/reason codes, sanitized responses, and bilingual status copy."""

from __future__ import annotations

import re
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

    # Both EN and EL must include stuck and watchlist_cap in chat.widgets.itemStatus
    for section_name, section in (("en", en_part), ("el", el_part)):
        m = re.search(r"itemStatus:\s*\{([^}]+)\}", section)
        assert m, f"Missing itemStatus block in {section_name}"
        block = m.group(1)
        assert "stuck:" in block, f"Missing stuck in {section_name}.chat.widgets.itemStatus"
        assert "watchlist_cap:" in block, f"Missing watchlist_cap in {section_name}.chat.widgets.itemStatus"


def test_admin_router_uses_structured_http_exceptions_and_i18n_covers_all_codes():
    repo_root = Path(__file__).resolve().parents[2]
    admin_src = (repo_root / "backend" / "app" / "routers" / "admin.py").read_text(encoding="utf-8")
    handlers_src = (repo_root / "backend" / "app" / "agent" / "handlers.py").read_text(encoding="utf-8")
    i18n_src = (repo_root / "frontend" / "src" / "i18n.ts").read_text(encoding="utf-8")

    # Zero raw HTTPException raises remain in admin.py
    assert "raise HTTPException(" not in admin_src

    # Owner Ops logic lives in app.services.admin_ops; its AdminOpsError codes surface
    # through the router's structured exception mapping.
    admin_ops_src = (repo_root / "backend" / "app" / "services" / "admin_ops.py").read_text(
        encoding="utf-8"
    )
    admin_src_all = admin_src + admin_ops_src
    admin_codes = set(re.findall(r'error_code="([a-z0-9_]+)"', admin_src_all))
    # Also include ternary error codes in admin.py
    admin_codes.update(
        re.findall(r'err_code\s*=\s*"([a-z0-9_]+)"', admin_src_all)
    )
    admin_codes.update(
        re.findall(r'"(radarr_not_configured|sonarr_not_configured|approval_not_found|approval_action_failed|plex_user_not_found|plex_invite_invalid|plex_invite_failed)"', admin_src_all)
    )
    assert len(admin_codes) >= 30

    # Extract _ADMIN_EXEC_ERROR_MESSAGES keys from handlers.py
    exec_block_match = re.search(
        r"_ADMIN_EXEC_ERROR_MESSAGES:\s*dict\[str,\s*tuple\[str,\s*str\]\]\s*=\s*\{([\s\S]*?)\n\}",
        handlers_src,
    )
    assert exec_block_match, "Missing _ADMIN_EXEC_ERROR_MESSAGES in handlers.py"
    exec_codes = set(re.findall(r'^\s*"([a-z0-9_]+)":', exec_block_match.group(1), re.MULTILINE))
    assert "admin_required" in exec_codes

    all_codes = admin_codes | exec_codes

    el_idx = i18n_src.index("const el: typeof en = {")
    en_part = i18n_src[:el_idx]
    el_part = i18n_src[el_idx:]

    for section_name, section in (("en", en_part), ("el", el_part)):
        # Locate admin.errors block
        invite_idx = section.index("invite: {")
        errors_match = re.search(r"errors:\s*\{([^}]+)\}", section[invite_idx:])
        assert errors_match, f"Missing admin.errors block in {section_name}"
        errors_block = errors_match.group(1)
        defined = set(re.findall(r"^\s*([a-z0-9_]+):", errors_block, re.MULTILINE))
        missing = sorted(all_codes - defined)
        assert not missing, f"Missing admin.errors keys in {section_name}: {missing}"


def test_admin_endpoints_return_structured_error_codes_and_invite_locale(
    client: TestClient, owner: User, monkeypatch
):
    from app.integrations import onboarding

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))

    # 1. Escalation not found
    r1 = client.patch("/api/admin/escalations/99999", json={"status": "resolved"})
    assert r1.status_code == 404
    assert r1.json()["error_code"] == "escalation_not_found"
    assert isinstance(r1.json()["detail"], str)

    # 2. User not found
    r2 = client.patch("/api/admin/users/99999", json={"can_request": False})
    assert r2.status_code == 404
    assert r2.json()["error_code"] == "user_not_found"

    # 3. Unknown integration
    r3 = client.post("/api/admin/integrations/not_a_service/test")
    assert r3.status_code == 404
    assert r3.json()["error_code"] == "unknown_integration"

    # 4. Invite validation error
    r4 = client.post(
        "/api/admin/users/invite",
        json={"identifier": "", "send_plex_invite": True, "send_welcome_email": True},
    )
    assert r4.status_code == 400
    assert r4.json()["error_code"] == "invite_identifier_required"

    # 5. Revert missing mutation
    r5 = client.post("/api/admin/shared-mutations/99999/revert")
    assert r5.status_code == 404
    assert r5.json()["error_code"] == "mutation_not_found"

    # 6. Invite locale propagation ("en" and "el")
    sent_calls: list[tuple[str, str | None]] = []

    async def fake_send_welcome_email(to_email: str, *, locale: str | None = None):
        sent_calls.append((to_email, locale))

    monkeypatch.setattr(onboarding, "send_welcome_email", fake_send_welcome_email)

    r_en = client.post(
        "/api/admin/users/invite",
        json={
            "identifier": "friend@example.com",
            "email": "friend@example.com",
            "send_plex_invite": False,
            "send_welcome_email": True,
            "locale": "en",
        },
    )
    assert r_en.status_code == 200
    assert r_en.json()["email_sent"] is True

    r_el = client.post(
        "/api/admin/users/invite",
        json={
            "identifier": "filos@example.com",
            "email": "filos@example.com",
            "send_plex_invite": False,
            "send_welcome_email": True,
            "locale": "el",
        },
    )
    assert r_el.status_code == 200
    assert r_el.json()["email_sent"] is True
    assert sent_calls == [("friend@example.com", "en"), ("filos@example.com", "el")]


@pytest.mark.asyncio
async def test_execute_admin_handlers_return_structured_error_codes_bilingual(
    viewer: User, owner: User, db, monkeypatch
):
    from app.agent import handlers
    from app.integrations import onboarding

    # Non-admin denied in both locales
    viewer.locale = "el"
    denied_el = await handlers.execute_admin_review_pulsarr_approval(
        ToolContext(user=viewer, session=db), {"request_id": "1", "decision": "approve"}
    )
    assert denied_el["ok"] is False
    assert denied_el["error_code"] == "admin_required"
    assert re.search(r"[\u0370-\u03FF]", denied_el["message"])

    viewer.locale = "en"
    denied_en = await handlers.execute_admin_review_pulsarr_approval(
        ToolContext(user=viewer, session=db), {"request_id": "1", "decision": "approve"}
    )
    assert denied_en["ok"] is False
    assert denied_en["error_code"] == "admin_required"
    assert "Admin" in denied_en["message"]

    # Upstream IntegrationError in execute_admin_* never leaks raw English string to Greek admins
    owner.locale = "el"
    ctx_el = ToolContext(user=owner, session=db)

    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))

    async def fail_pulsarr(_req_id, notes=None):
        raise IntegrationError("pulsarr", "secret-internal-trace: Connection refused")

    monkeypatch.setattr(handlers.pulsarr, "approve_request", fail_pulsarr)
    res_appr = await handlers.execute_admin_review_pulsarr_approval(
        ctx_el, {"request_id": "42", "decision": "approve", "title": "Dune"}
    )
    assert res_appr["ok"] is False
    assert res_appr["error_code"] == "approval_action_failed"
    _assert_no_leaks(res_appr["message"])
    assert re.search(r"[\u0370-\u03FF]", res_appr["message"])

    # execute_admin_fix_stuck_download
    monkeypatch.setattr(type(handlers.qbittorrent), "configured", property(lambda self: False))
    res_dl = await handlers.execute_admin_fix_stuck_download(
        ctx_el, {"action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"}
    )
    assert res_dl["ok"] is False
    assert res_dl["error_code"] == "qbittorrent_not_configured"
    assert re.search(r"[\u0370-\u03FF]", res_dl["message"])

    # execute_admin_reply_escalation
    res_esc = await handlers.execute_admin_reply_escalation(
        ctx_el, {"escalation_id": 99999, "status": "resolved"}
    )
    assert res_esc["ok"] is False
    assert res_esc["error_code"] == "escalation_not_found"
    assert res_esc["error_params"] == {"id": "99999"}
    assert re.search(r"[\u0370-\u03FF]", res_esc["message"])

    # execute_admin_invite_plex_user
    async def fail_invite(**_kwargs):
        raise IntegrationError("plex", "secret-internal-trace: 404", status_code=404)

    monkeypatch.setattr(onboarding, "invite_plex_user", fail_invite)
    res_inv = await handlers.execute_admin_invite_plex_user(
        ctx_el, {"identifier": "ghost_user", "send_plex_invite": True}
    )
    assert res_inv["ok"] is False
    assert res_inv["error_code"] == "plex_user_not_found"
    _assert_no_leaks(res_inv["message"])
    assert re.search(r"[\u0370-\u03FF]", res_inv["message"])

    # execute_admin_revert_subtitle_timing
    monkeypatch.setattr(type(handlers.omnisub), "configured", property(lambda self: False))
    res_sub = await handlers.execute_admin_revert_subtitle_timing(ctx_el, {"audit_id": 1})
    assert res_sub["ok"] is False
    assert res_sub["error_code"] == "omnisub_not_configured"
    assert re.search(r"[\u0370-\u03FF]", res_sub["message"])

