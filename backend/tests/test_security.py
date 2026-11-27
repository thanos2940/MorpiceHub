"""Session signing, token encryption, authorisation, and rate limiting."""

import pytest
from sqlmodel import Session

from app.agent.loop import check_rate_limit, record_usage
from app.auth.plex_oauth import authorise
from app.config import settings
from app.integrations.tautulli import tautulli
from app.security import (
    decrypt_token,
    encrypt_token,
    issue_pin_cookie,
    issue_session,
    read_pin_cookie,
    read_session,
)


def test_session_round_trips():
    assert read_session(issue_session(42)) == 42


def test_tampered_session_is_rejected():
    cookie = issue_session(42)
    assert read_session(cookie[:-4] + "aaaa") is None
    assert read_session("garbage") is None
    assert read_session(None) is None


def test_plex_token_encryption_round_trips():
    ciphertext = encrypt_token("plex-secret-token")
    assert ciphertext != "plex-secret-token"
    assert decrypt_token(ciphertext) == "plex-secret-token"


def test_undecryptable_token_returns_none_rather_than_raising():
    """A rotated SESSION_SECRET must degrade to a re-login, not a crash."""
    assert decrypt_token("not-a-real-fernet-token") is None
    assert decrypt_token(None) is None


def test_pin_cookie_round_trips():
    cookie = issue_pin_cookie(123, "ABCD")
    assert read_pin_cookie(cookie) == (123, "ABCD")
    assert read_pin_cookie("tampered") is None


async def test_owner_is_authorised_as_admin(monkeypatch):
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    decision = await authorise({"plex_user_id": "1", "username": "thanos"}, "token")
    assert decision["allowed"] is True
    assert decision["is_admin"] is True


async def test_known_tautulli_user_is_authorised(monkeypatch):
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_find_user(plex_user_id):
        return {"user_id": "1001"} if plex_user_id == "1001" else None

    monkeypatch.setattr(tautulli, "find_user", fake_find_user)

    decision = await authorise({"plex_user_id": "1001", "username": "nikos"}, "token")
    assert decision["allowed"] is True
    assert decision["is_admin"] is False
    assert decision["tautulli_user_id"] == "1001"


async def test_stranger_is_rejected(monkeypatch):
    """A valid Plex account with no access to this server must not get in."""
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-abc")
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_find_user(_plex_user_id):
        return None

    async def fake_resources(_token):
        return [{"clientIdentifier": "some-other-server"}]

    monkeypatch.setattr(tautulli, "find_user", fake_find_user)
    from app.auth.plex_oauth import plex_tv

    monkeypatch.setattr(plex_tv, "get_resources", fake_resources)

    decision = await authorise({"plex_user_id": "9999", "username": "stranger"}, "token")
    assert decision["allowed"] is False


async def test_shared_access_falls_back_to_plex_resources(monkeypatch):
    """A user with access who has never streamed isn't in Tautulli yet."""
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-abc")
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: False))

    async def fake_resources(_token):
        return [{"clientIdentifier": "machine-abc"}]

    from app.auth.plex_oauth import plex_tv

    monkeypatch.setattr(plex_tv, "get_resources", fake_resources)

    decision = await authorise({"plex_user_id": "5005", "username": "newbie"}, "token")
    assert decision["allowed"] is True
    assert decision["tautulli_user_id"] is None


def test_rate_limit_triggers_at_the_configured_ceiling(viewer, db: Session, monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 3)

    for _ in range(3):
        assert check_rate_limit(db, viewer) is None
        record_usage(db, viewer)

    wait = check_rate_limit(db, viewer)
    assert wait is not None and wait > 0


def test_rate_limit_disabled_when_zero(viewer, db: Session, monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 0)
    for _ in range(10):
        record_usage(db, viewer)
    assert check_rate_limit(db, viewer) is None


def test_public_user_never_exposes_the_plex_token(as_viewer, viewer, db):
    viewer.plex_token_encrypted = encrypt_token("super-secret")
    db.add(viewer)
    db.commit()

    response = as_viewer.get("/api/auth/me")
    assert response.status_code == 200
    body = response.json()

    assert "plex_token_encrypted" not in body
    assert "super-secret" not in str(body)
    assert body["can_request"] is True


@pytest.mark.parametrize(
    "path",
    ["/api/status", "/api/status/me", "/api/chat/conversations", "/api/auth/me"],
)
def test_protected_routes_require_a_session(client, path):
    assert client.get(path).status_code == 401
