"""Tests for get_playback_logs privacy isolation and admin diagnostics mode."""

from __future__ import annotations

import asyncio
import time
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


@pytest.mark.asyncio
async def test_get_playback_logs_runs_upstream_calls_concurrently(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: True)
    )

    in_flight = 0
    max_in_flight = 0

    def _enter() -> None:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)

    def _exit() -> None:
        nonlocal in_flight
        in_flight -= 1

    async def slow_sessions(user_id):
        assert user_id == viewer.tautulli_user_id
        _enter()
        try:
            await asyncio.sleep(0.10)
            return [{"title": "Dune: Part Two", "player": "Apple TV"}]
        finally:
            _exit()

    async def slow_users():
        _enter()
        try:
            await asyncio.sleep(0.10)
            return [
                {"user_id": "1001", "username": "nikos", "friendly_name": "NikosK"},
                {"user_id": "3003", "username": "maria_plex", "friendly_name": "Maria"},
            ]
        finally:
            _exit()

    raw_log = "\n".join(
        [
            _log_line("DEBUG", "Transcode decision for NikosK watching Dune: Part Two"),
            _log_line("ERROR", "Subtitle burn failed for maria_plex"),
        ]
    )

    async def slow_log():
        _enter()
        try:
            await asyncio.sleep(0.15)
            return raw_log
        finally:
            _exit()

    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", slow_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_users", slow_users)
    monkeypatch.setattr(handlers.plex, "get_server_log", slow_log)

    t0 = time.perf_counter()
    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    elapsed = time.perf_counter() - t0

    # All three upstream calls must overlap instead of running sequentially.
    assert max_in_flight == 3
    # Sum of delays is 0.35s; concurrent execution should track the 0.15s slowest call.
    assert elapsed < 0.30
    assert res["watching"] == "Dune: Part Two"
    joined = "\n".join(res["lines"])
    assert "Dune: Part Two" in joined
    assert "maria_plex" not in joined.lower()


@pytest.mark.asyncio
async def test_get_playback_logs_plex_error_with_tautulli_configured(
    viewer, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: True)
    )

    async def fail_log():
        raise IntegrationError("plex", "Connection refused")

    async def fail_sessions(_uid):
        raise IntegrationError("tautulli", "timeout")

    async def fake_users():
        return [{"user_id": "1001", "username": "nikos"}]

    monkeypatch.setattr(handlers.plex, "get_server_log", fail_log)
    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", fail_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_users", fake_users)

    res = await get_playback_logs(ToolContext(user=viewer, session=db))
    assert "error" in res
    assert "not reachable" in res["error"]
    assert isinstance(res.get("_options"), list) and len(res["_options"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_source", ["plex", "sessions", "users"])
async def test_get_playback_logs_reraises_unexpected_errors(
    viewer, db, monkeypatch, failing_source
):
    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.tautulli), "configured", property(lambda self: True)
    )

    async def fake_log():
        if failing_source == "plex":
            raise RuntimeError("unexpected plex boom")
        return _log_line("DEBUG", "Transcode decision for nikos")

    async def fake_sessions(_uid):
        if failing_source == "sessions":
            raise RuntimeError("unexpected sessions boom")
        return []

    async def fake_users():
        if failing_source == "users":
            raise RuntimeError("unexpected users boom")
        return []

    monkeypatch.setattr(handlers.plex, "get_server_log", fake_log)
    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", fake_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_users", fake_users)

    with pytest.raises(RuntimeError, match=f"unexpected {failing_source} boom"):
        await get_playback_logs(ToolContext(user=viewer, session=db))
