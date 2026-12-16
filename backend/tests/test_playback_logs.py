"""Tests for get_playback_logs privacy isolation and admin diagnostics mode."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest

from app.agent import handlers
from app.agent.handlers import ToolContext, get_playback_logs
from app.integrations.base import IntegrationError
from app.models import Role, User


def _plex_ts(minutes_ago: int = 1) -> str:
    dt = datetime.now() - timedelta(minutes=minutes_ago)
    return dt.strftime("%b %d, %Y %H:%M:%S.123")


def _log_line(level: str, message: str, minutes_ago: int = 1) -> str:
    return f"{_plex_ts(minutes_ago)} [0x7f8b1c00] {level} - {message}"


@pytest.mark.asyncio
async def test_get_playback_logs_unconfigured_plex(viewer, db, monkeypatch):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: False))

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert res == {"error": "Direct server access is not configured."}


@pytest.mark.asyncio
async def test_get_playback_logs_plex_fetch_error(viewer, db, monkeypatch):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: False)
    )

    async def fail_log():
        raise IntegrationError("plex", "Connection refused")

    monkeypatch.setattr(handlers.plex, "get_server_log", fail_log)

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert "error" in res
    assert "not reachable" in res["error"]
    assert isinstance(res.get("_options"), list) and len(res["_options"]) == 1


@pytest.mark.asyncio
async def test_get_playback_logs_empty_or_stale_fallback(viewer, db, monkeypatch):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: False)
    )

    stale_log = _log_line("ERROR", "Transcoder stalled for nikos", minutes_ago=90)

    async def fake_log():
        return stale_log

    monkeypatch.setattr(handlers.plex, "get_server_log", fake_log)

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert res["lines"] == []
    assert "No relevant log activity" in res["note"]
    assert isinstance(res.get("_options"), list) and len(res["_options"]) == 1


@pytest.mark.asyncio
async def test_get_playback_logs_non_admin_filters_foreign_users_and_redacts(
    viewer, owner, db, monkeypatch
):
    # Add another DB user to verify DB foreign_markers are collected too.
    db_other = User(
        plex_uuid="uuid-elena",
        plex_user_id="2002",
        username="elena",
        role=Role.USER,
    )
    db.add(db_other)
    db.commit()

    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: True)
    )

    async def fake_sessions(user_id):
        assert user_id == viewer.tautulli_user_id
        return [
            {
                "title": "Dune: Part Two",
                "player": "Apple TV",
                "product": "Plex for Apple TV",
                "session_key": "sess-99",
            }
        ]

    async def fake_users():
        return [
            "not-a-dict",
            {
                "user_id": "1001",
                "username": "nikos",
                "friendly_name": "NikosK",
            },
            {
                "user_id": "3003",
                "username": "maria_plex",
                "friendly_name": "MariaFriendly",
            },
        ]

    raw_log = "\n".join(
        [
            _log_line(
                "DEBUG",
                "Transcode decision for NikosK on Apple TV watching Dune: Part Two "
                "from /mnt/media/movies/Dune.mkv (192.168.1.55) X-Plex-Token=secret123",
            ),
            _log_line(
                "ERROR",
                "Transcoder failed for elena on /mnt/media/movies/Secret.mkv",
            ),
            _log_line(
                "ERROR",
                "Subtitle burn failed for MariaFriendly watching Heat",
            ),
            _log_line(
                "WARN",
                "Hardware transcode throttled for maria_plex",
            ),
            _log_line(
                "ERROR",
                "Transcoder process exited unexpectedly with code 1",
            ),
        ]
    )

    async def fake_log():
        return raw_log

    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", fake_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_users", fake_users)
    monkeypatch.setattr(handlers.plex, "get_server_log", fake_log)

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert res["watching"] == "Dune: Part Two"
    assert "privacy_note" in res
    assert "plain language" in res["reading_note"]

    joined = "\n".join(res["lines"])
    # Own line and generic server error survive.
    assert "Dune: Part Two" in joined
    assert "Transcoder process exited unexpectedly" in joined
    # Foreign DB and Tautulli users are stripped completely (even ERROR/WARN).
    assert "elena" not in joined.lower()
    assert "mariafriendly" not in joined.lower()
    assert "maria_plex" not in joined.lower()
    assert "Heat" not in joined
    # Sensitive data is redacted.
    assert "192.168.1.55" not in joined
    assert "[ip]" in joined
    assert "secret123" not in joined
    assert "/mnt/media/movies/" not in joined
    assert ".../Dune.mkv" in joined


@pytest.mark.asyncio
async def test_get_playback_logs_non_admin_tolerates_tautulli_errors(
    viewer, owner, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: True)
    )

    async def fail_sessions(_uid):
        raise IntegrationError("tautulli", "timeout")

    async def fail_users():
        raise IntegrationError("tautulli", "timeout")

    raw_log = "\n".join(
        [
            _log_line("DEBUG", "Transcode throttled for nikos"),
            _log_line("ERROR", "Transcode error for thanos"),
        ]
    )

    async def fake_log():
        return raw_log

    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", fail_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_users", fail_users)
    monkeypatch.setattr(handlers.plex, "get_server_log", fake_log)

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert res["watching"] is None
    assert "privacy_note" in res
    joined = "\n".join(res["lines"])
    assert "nikos" in joined
    assert "thanos" not in joined


@pytest.mark.asyncio
async def test_get_playback_logs_admin_unfiltered_mode(
    owner, viewer, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: False)
    )

    raw_log = "\n".join(
        [
            _log_line(
                "DEBUG",
                "Transcode decision for nikos from /mnt/media/movies/Dune.mkv X-Plex-Token=tok999",
            ),
            _log_line(
                "ERROR",
                "Subtitle burn failed for maria on 10.0.0.12",
            ),
        ]
    )

    async def fake_log():
        return raw_log

    monkeypatch.setattr(handlers.plex, "get_server_log", fake_log)

    res = await get_playback_logs(ToolContext(user=owner, session=db))
    assert "privacy_note" not in res
    assert "Admin diagnostics mode" in res["reading_note"]

    joined = "\n".join(res["lines"])
    assert "nikos" in joined
    assert "maria" in joined
    # Paths and IPs are preserved for admin triage, while tokens are still redacted.
    assert "/mnt/media/movies/Dune.mkv" in joined
    assert "10.0.0.12" in joined
    assert "tok999" not in joined
