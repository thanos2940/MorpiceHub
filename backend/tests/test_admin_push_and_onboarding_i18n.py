"""Tests for per-recipient admin push localization and bilingual onboarding welcome emails."""

from __future__ import annotations

import asyncio
import time
from email import message_from_string
from email.header import decode_header

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlmodel import Session

from app import push, watchdog
from app.agent import handlers, loop, tools
from app.config import settings
from app.db import engine
from app.integrations import onboarding
from app.integrations.pulsarr import pulsarr
from app.models import Role, User
from app.security import COOKIE_NAME, issue_session


def _decode_subject(raw_subject: str) -> str:
    parts = decode_header(raw_subject)
    decoded: list[str] = []
    for chunk, charset in parts:
        if isinstance(chunk, bytes):
            decoded.append(chunk.decode(charset or "utf-8"))
        else:
            decoded.append(chunk)
    return "".join(decoded)


def _create_admin(db: Session, *, plex_uuid: str, username: str, locale: str) -> User:
    admin = User(
        plex_uuid=plex_uuid,
        plex_user_id=plex_uuid,
        username=username,
        email=f"{username}@example.com",
        role=Role.ADMIN,
        locale=locale,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)
    return admin


def test_push_copy_parity_includes_admin_templates():
    assert set(push._COPY["el"].keys()) == set(push._COPY["en"].keys())
    for key in (
        "admin_stuck_downloads_title",
        "admin_pending_approvals_title",
        "admin_escalation_title",
    ):
        assert key in push._COPY["el"]
        assert key in push._COPY["en"]


@pytest.mark.asyncio
async def test_notify_admins_localizes_per_admin_and_preserves_raw_compat(
    db: Session, owner: User, monkeypatch: pytest.MonkeyPatch
):
    owner.locale = "el"
    db.add(owner)
    db.commit()
    en_admin = _create_admin(db, plex_uuid="plex-en-admin", username="alex_en", locale="en")
    fallback_admin = _create_admin(db, plex_uuid="plex-fb-admin", username="fallback", locale="fr")

    delivered: dict[int, tuple[str, str, str, str]] = {}

    async def fake_notify_user(user_id: int, title: str, body: str, url: str = "/", tag: str = ""):
        delivered[user_id] = (title, body, url, tag)
        return 1

    monkeypatch.setattr(push, "notify_user", fake_notify_user)

    # 1. Template-based per-admin localized push
    count = await push.notify_admins(
        template_key="admin_stuck_downloads",
        body="Dune, Alien",
        url="/admin",
        tag="admin-stuck-downloads",
        count=2,
    )
    assert count == 3
    assert delivered[owner.id][0] == "Κολλημένες λήψεις χρειάζονται έλεγχο (2)"
    assert delivered[en_admin.id][0] == "Stuck download(s) need attention (2)"
    # Unknown locale falls back to settings.default_locale ("el")
    assert delivered[fallback_admin.id][0] == "Κολλημένες λήψεις χρειάζονται έλεγχο (2)"
    assert delivered[owner.id][1] == "Dune, Alien"
    assert delivered[en_admin.id][1] == "Dune, Alien"

    # 2. Raw title/body backward compatibility
    delivered.clear()
    count_raw = await push.notify_admins(
        title="Custom Raw Title",
        body="Custom Raw Body",
        url="/admin",
        tag="custom-tag",
    )
    assert count_raw == 3
    assert delivered[owner.id] == ("Custom Raw Title", "Custom Raw Body", "/admin", "custom-tag")
    assert delivered[en_admin.id] == ("Custom Raw Title", "Custom Raw Body", "/admin", "custom-tag")


@pytest.mark.asyncio
async def test_notify_admins_batches_locale_query_bounds_concurrency_and_isolates_errors(
    db: Session, owner: User, monkeypatch: pytest.MonkeyPatch
):
    owner.locale = "el"
    db.add(owner)
    db.commit()

    admins: list[User] = [owner]
    for idx in range(5):
        admins.append(
            _create_admin(
                db,
                plex_uuid=f"plex-batch-admin-{idx}",
                username=f"batch_admin_{idx}",
                locale="en" if idx % 2 == 0 else "el",
            )
        )

    monkeypatch.setattr(push, "_CHECK_CONCURRENCY", 3)

    failing_admin_id = admins[2].id
    expected_locales = {adm.id: adm.locale for adm in admins}

    in_flight = 0
    max_in_flight = 0
    delay = 0.05
    delivered: dict[int, tuple[str, str]] = {}

    async def slow_notify_user(
        user_id: int, title: str, body: str, url: str = "/", tag: str = ""
    ) -> int:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            if user_id == failing_admin_id:
                raise RuntimeError("transient push error")
            delivered[user_id] = (title, body)
            return 1
        finally:
            in_flight -= 1

    monkeypatch.setattr(push, "notify_user", slow_notify_user)

    user_queries: list[str] = []

    def _track_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        if "FROM users" in statement:
            user_queries.append(statement)

    event.listen(engine, "before_cursor_execute", _track_sql)
    try:
        t0 = time.monotonic()
        count = await push.notify_admins(
            template_key="admin_stuck_downloads",
            body="Dune",
            url="/admin?tab=downloads",
            tag="admin-stuck-downloads",
            count=1,
        )
        elapsed = time.monotonic() - t0
    finally:
        event.remove(engine, "before_cursor_execute", _track_sql)

    assert count == 5
    # Single SELECT (User.id, User.locale) query regardless of 6 admins.
    assert len(user_queries) == 1
    assert max_in_flight == 3
    # 6 admins at concurrency 3 take ~2 batches (0.10s) vs 6 serial (0.30s).
    assert elapsed < delay * 4.5
    assert failing_admin_id not in delivered
    for admin_id, admin_locale in expected_locales.items():
        if admin_id == failing_admin_id:
            continue
        expected_title = (
            "Stuck download(s) need attention (1)"
            if admin_locale == "en"
            else "Κολλημένες λήψεις χρειάζονται έλεγχο (1)"
        )
        assert delivered[admin_id] == (expected_title, "Dune")


@pytest.mark.asyncio
async def test_watchdog_stuck_downloads_and_approvals_localize_per_admin(
    db: Session, owner: User, monkeypatch: pytest.MonkeyPatch
):
    owner.locale = "el"
    db.add(owner)
    db.commit()
    en_admin = _create_admin(db, plex_uuid="plex-wd-en", username="wd_en", locale="en")

    delivered: list[tuple[int, str, str, str]] = []

    async def fake_notify_user(user_id: int, title: str, body: str, url: str = "/", tag: str = ""):
        delivered.append((user_id, title, body, url))
        return 1

    monkeypatch.setattr(push, "notify_user", fake_notify_user)

    # Stuck download alert via watchdog
    monkeypatch.setattr(watchdog.radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(watchdog.radarr, "api_key", "rad-key")

    async def fake_telemetry(user, *, include_tags: bool = False):
        return {
            "downloads": [
                {
                    "hash": "abc123",
                    "title": "Dune: Part Two",
                    "stuck": True,
                    "needs_owner": True,
                    "stuck_reason": "no_space",
                }
            ]
        }

    monkeypatch.setattr(watchdog, "get_filtered_download_telemetry", fake_telemetry)
    state = watchdog.WatchdogState()
    sent = await watchdog._check_stuck_downloads_notifications(state)
    assert sent == 2
    by_user = {uid: (title, body, url) for uid, title, body, url in delivered}
    assert by_user[en_admin.id][0] == "Stuck download(s) need attention (1)"
    assert by_user[owner.id][0] == "Κολλημένες λήψεις χρειάζονται έλεγχο (1)"
    assert "Dune: Part Two" in by_user[en_admin.id][1]
    assert by_user[en_admin.id][2] == "/admin?tab=downloads"
    assert by_user[owner.id][2] == "/admin?tab=downloads"

    # Pending approval alert via watchdog
    delivered.clear()

    async def fake_approvals():
        return [{"id": "req-99", "title": "Arrival", "username": "nikos"}]

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", fake_approvals)

    sent_app = await watchdog._check_pending_approvals_notifications(state)
    assert sent_app == 2
    by_user = {uid: (title, body, url) for uid, title, body, url in delivered}
    assert by_user[en_admin.id][0] == "Pending approval(s) (1)"
    assert by_user[owner.id][0] == "Αιτήματα σε αναμονή έγκρισης (1)"
    assert "Arrival" in by_user[en_admin.id][1]
    assert by_user[en_admin.id][2] == "/admin?tab=approvals"
    assert by_user[owner.id][2] == "/admin?tab=approvals"


@pytest.mark.asyncio
async def test_escalation_push_uses_each_admin_locale_not_reporter_locale(
    db: Session, owner: User, viewer: User, monkeypatch: pytest.MonkeyPatch
):
    owner.locale = "el"
    db.add(owner)
    viewer.locale = "el"
    db.add(viewer)
    db.commit()
    en_admin = _create_admin(db, plex_uuid="plex-esc-en", username="esc_en", locale="en")

    delivered: dict[int, tuple[str, str]] = {}

    async def fake_notify_user(user_id: int, title: str, body: str, url: str = "/", tag: str = ""):
        delivered[user_id] = (title, body)
        return 1

    monkeypatch.setattr(push, "notify_user", fake_notify_user)

    ctx = handlers.ToolContext(
        user=viewer,
        session=db,
        conversation_id=None,
    )
    res = await handlers.execute_contact_owner(
        ctx,
        {"summary": "Playback keeps buffering on Samsung TV", "diagnostics": {}},
    )
    assert res["ok"] is True
    assert delivered[en_admin.id][0] == f"New issue report from {viewer.username}"
    assert delivered[owner.id][0] == f"Νέα αναφορά από {viewer.username}"
    assert delivered[en_admin.id][1] == "Playback keeps buffering on Samsung TV"


def _patch_smtp_capture(monkeypatch: pytest.MonkeyPatch, sent: list[str]) -> None:
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(settings, "smtp_port", 587)
    monkeypatch.setattr(settings, "smtp_username", "bot@example.com")
    monkeypatch.setattr(settings, "smtp_password", "secret")
    monkeypatch.setattr(settings, "smtp_from", "bot@example.com")
    monkeypatch.setattr(settings, "smtp_use_tls", False)

    class FakeSMTP:
        def __init__(self, host, port, timeout=15):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def starttls(self):
            pass

        def login(self, user, password):
            pass

        def sendmail(self, sender, recipients, msg_str):
            sent.append(msg_str)

    monkeypatch.setattr(onboarding.smtplib, "SMTP", FakeSMTP)


@pytest.mark.asyncio
async def test_send_welcome_email_bilingual_and_template_resolution(
    tmp_path, monkeypatch: pytest.MonkeyPatch
):
    sent: list[str] = []
    _patch_smtp_capture(monkeypatch, sent)
    monkeypatch.setattr(settings, "content_dir", tmp_path)
    monkeypatch.setattr(settings, "welcome_template_path", None)
    monkeypatch.setattr(onboarding, "WELCOME_HTML", tmp_path / "missing_tautulli.html")

    # 1. No HTML template at all -> sends plain-text-only localized English email
    assert onboarding._resolve_welcome_html_path("en") is None
    await onboarding.send_welcome_email("alice@example.com", locale="en")
    msg = message_from_string(sent[-1])
    assert _decode_subject(msg["Subject"]) == "Welcome to MorpicePlex!"
    assert not msg.is_multipart()
    assert msg.get_content_type() == "text/plain"
    plain_text = msg.get_payload(decode=True).decode("utf-8")
    assert "Pin the Movies & TV Shows libraries" in plain_text

    # 2. Generic welcome.html + locale-specific welcome.en.html -> selects welcome.en.html
    generic_html = tmp_path / "welcome.html"
    generic_html.write_text("<html><body>Greek generic HTML</body></html>", encoding="utf-8")
    en_html = tmp_path / "welcome.en.html"
    en_html.write_text("<html><body>English HTML guide</body></html>", encoding="utf-8")

    assert onboarding._resolve_welcome_html_path("en") == en_html
    assert onboarding._resolve_welcome_html_path("el") == generic_html
    assert onboarding._resolve_welcome_html_path() == generic_html

    await onboarding.send_welcome_email("bob@example.com", locale="en")
    msg_en = message_from_string(sent[-1])
    assert _decode_subject(msg_en["Subject"]) == "Welcome to MorpicePlex!"
    assert msg_en.is_multipart()
    parts = {p.get_content_type(): p.get_payload(decode=True).decode("utf-8") for p in msg_en.get_payload()}
    assert "Welcome to MorpicePlex!" in parts["text/plain"]
    assert "English HTML guide" in parts["text/html"]

    # 3. Omitted locale -> falls back to settings.default_locale ("el")
    await onboarding.send_welcome_email("nikos@example.com")
    msg_el = message_from_string(sent[-1])
    assert _decode_subject(msg_el["Subject"]) == "Καλώς ήρθες στο MorpicePlex!"
    parts_el = {p.get_content_type(): p.get_payload(decode=True).decode("utf-8") for p in msg_el.get_payload()}
    assert "Καλώς ήρθες στο MorpicePlex!" in parts_el["text/plain"]
    assert "Greek generic HTML" in parts_el["text/html"]


def test_admin_invite_endpoint_forwards_locale(
    client: TestClient, owner: User, monkeypatch: pytest.MonkeyPatch
):
    captured: list[tuple[str, str | None]] = []

    async def fake_send_email(recipient: str, subject: str | None = None, locale: str | None = None):
        captured.append((recipient, locale))

    monkeypatch.setattr(onboarding, "send_welcome_email", fake_send_email)
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))

    resp = client.post(
        "/api/admin/users/invite",
        json={
            "identifier": "",
            "email": "english.friend@example.com",
            "send_plex_invite": False,
            "send_welcome_email": True,
            "locale": "en",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["email_sent"] is True
    assert captured == [("english.friend@example.com", "en")]


@pytest.mark.asyncio
async def test_admin_invite_chat_tool_schema_and_locale_flow(
    db: Session, owner: User, monkeypatch: pytest.MonkeyPatch
):
    invite_decl = next(t for t in tools.ADMIN_TOOL_DECLARATIONS if t["name"] == "admin_invite_plex_user")
    assert invite_decl["parameters"]["properties"]["locale"]["enum"] == ["el", "en"]

    ctx = handlers.ToolContext(user=owner, session=db, conversation_id=None)
    prepared = await handlers.prepare_admin_invite_plex_user(
        ctx,
        identifier="",
        email="friend@example.com",
        send_plex_invite=False,
        send_welcome_email=True,
        locale="en",
    )
    conf = prepared["confirmation"]
    assert conf["locale"] == "en"

    preview = loop._public_confirmation(conf)
    assert preview["invite"]["locale"] == "en"

    captured: list[tuple[str, str | None]] = []

    async def fake_send_email(recipient: str, subject: str | None = None, locale: str | None = None):
        captured.append((recipient, locale))

    monkeypatch.setattr(onboarding, "send_welcome_email", fake_send_email)
    executed = await handlers.execute_admin_invite_plex_user(ctx, conf)
    assert executed["ok"] is True
    assert executed["email_sent"] is True
    assert captured == [("friend@example.com", "en")]
