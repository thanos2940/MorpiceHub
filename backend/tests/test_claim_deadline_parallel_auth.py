"""Tests for bounded /auth/claim deadline, parallel authorise(), cache deadlines, and background Pulsarr mapping."""

from __future__ import annotations

import asyncio
import logging
import time

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.auth import plex_oauth
from app.auth.plex_oauth import authorise, plex_tv
from app.config import settings
from app.integrations.base import (
    IntegrationError,
    ServiceClient,
    async_ttl_cache,
    scoped_request_deadline,
)
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import User
from app.routers import auth as auth_router
from app.security import COOKIE_NAME, PIN_COOKIE_NAME, issue_pin_cookie


def _setup_claim_env(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    plex_user_id: str = "4100",
    configure_pulsarr: bool = True,
) -> dict[str, str | None]:
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(9001, "WXYZ"))
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-hub-1")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    if configure_pulsarr:
        monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr-test:3003")
        monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    else:
        monkeypatch.setattr(pulsarr, "base_url", "")
        monkeypatch.setattr(pulsarr, "api_key", "")

    account = {
        "plex_user_id": plex_user_id,
        "plex_uuid": f"uuid-{plex_user_id}",
        "username": f"user-{plex_user_id}",
        "email": f"user-{plex_user_id}@example.com",
        "avatar_url": None,
    }

    async def ok_check_pin(_pin_id: int, _code: str) -> str:
        return "plex-auth-token"

    async def ok_get_account(_token: str) -> dict[str, str | None]:
        return account

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", ok_get_account)
    return account


# ---------------------------------------------------------------------------
# 1. async_ttl_cache coalesced waiter deadline enforcement
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_async_ttl_cache_coalesced_waiter_honors_deadline_without_canceling_shared_task():
    started = asyncio.Event()
    release = asyncio.Event()
    fetch_calls = 0

    class DummyClient(ServiceClient):
        name = "tautulli"

        @async_ttl_cache(ttl=60)
        async def get_users(self) -> list[dict]:
            nonlocal fetch_calls
            fetch_calls += 1
            started.set()
            await release.wait()
            return [{"user_id": "42"}]

    dummy = DummyClient("http://tautulli.local:8181")

    # Caller A starts without any deadline.
    unbounded_task = asyncio.create_task(dummy.get_users())
    await started.wait()

    # Caller B coalesces with a tight deadline and must not block on Caller A.
    t0 = time.monotonic()
    with scoped_request_deadline(0.08):
        with pytest.raises(IntegrationError) as exc_info:
            await dummy.get_users()
    elapsed = time.monotonic() - t0

    assert elapsed < 0.5
    assert exc_info.value.service == "tautulli"
    assert "timed out" in exc_info.value.public_message.lower()
    assert not unbounded_task.done()

    # Releasing the upstream call completes Caller A and populates the cache.
    release.set()
    result = await unbounded_task
    assert result == [{"user_id": "42"}]
    assert fetch_calls == 1
    assert await dummy.get_users() == [{"user_id": "42"}]
    assert fetch_calls == 1


@pytest.mark.asyncio
async def test_async_ttl_cache_expired_deadline_skips_new_fetch_but_allows_warm_hit():
    fetch_calls = 0

    class DummyClient(ServiceClient):
        name = "tautulli"

        @async_ttl_cache(ttl=60)
        async def get_users(self) -> list[dict]:
            nonlocal fetch_calls
            fetch_calls += 1
            return [{"user_id": "7"}]

    dummy = DummyClient("http://tautulli.local:8181")

    with scoped_request_deadline(-0.1):
        with pytest.raises(IntegrationError) as exc_info:
            await dummy.get_users()
    assert exc_info.value.service == "tautulli"
    assert fetch_calls == 0

    # Warm the cache; a warm cache hit still succeeds even under an expired deadline.
    assert await dummy.get_users() == [{"user_id": "7"}]
    assert fetch_calls == 1
    with scoped_request_deadline(-0.1):
        assert await dummy.get_users() == [{"user_id": "7"}]
    assert fetch_calls == 1


# ---------------------------------------------------------------------------
# 2. Parallel authorise() behavior and grace window
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_authorise_returns_immediately_when_tautulli_wins_and_cancels_plex(monkeypatch):
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-hub-1")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    plex_cancelled = asyncio.Event()

    async def fast_tautulli(plex_user_id: str) -> dict:
        await asyncio.sleep(0.02)
        return {"user_id": plex_user_id}

    async def hanging_plex(_token: str) -> list[dict]:
        try:
            await asyncio.sleep(20)
        except asyncio.CancelledError:
            plex_cancelled.set()
            raise
        return []

    monkeypatch.setattr(tautulli, "find_user", fast_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", hanging_plex)

    t0 = time.monotonic()
    decision = await authorise({"plex_user_id": "1001", "username": "nikos"}, "token")
    elapsed = time.monotonic() - t0

    assert decision["allowed"] is True
    assert decision["tautulli_user_id"] == "1001"
    assert decision["reason"] == "known to Tautulli"
    assert elapsed < 0.5
    assert plex_cancelled.is_set()


@pytest.mark.asyncio
async def test_authorise_waits_grace_window_when_plex_wins_first_and_gets_tautulli_id(monkeypatch):
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-hub-1")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    async def slightly_slower_tautulli(plex_user_id: str) -> dict:
        await asyncio.sleep(0.08)
        return {"user_id": plex_user_id}

    async def fast_plex(_token: str) -> list[dict]:
        return [{"clientIdentifier": "machine-hub-1"}]

    monkeypatch.setattr(tautulli, "find_user", slightly_slower_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", fast_plex)

    decision = await authorise({"plex_user_id": "2002", "username": "elena"}, "token")

    assert decision["allowed"] is True
    assert decision["tautulli_user_id"] == "2002"
    assert decision["reason"] == "known to Tautulli"


@pytest.mark.asyncio
async def test_authorise_cancels_hanging_tautulli_after_grace_window_without_canceling_shared_cache(
    monkeypatch,
):
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-hub-1")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(plex_oauth, "TAUTULLI_GRACE_WINDOW_SECONDS", 0.1)

    tautulli_started = asyncio.Event()
    tautulli_release = asyncio.Event()
    tautulli_cancelled = False

    async def slow_command(cmd: str, **_kwargs):
        nonlocal tautulli_cancelled
        assert cmd == "get_users"
        tautulli_started.set()
        try:
            await tautulli_release.wait()
        except asyncio.CancelledError:
            tautulli_cancelled = True
            raise
        return [{"user_id": "3003"}]

    async def fast_plex(_token: str) -> list[dict]:
        return [{"clientIdentifier": "machine-hub-1"}]

    monkeypatch.setattr(tautulli, "command", slow_command)
    monkeypatch.setattr(plex_tv, "get_resources", fast_plex)

    # Another caller already holds an unbounded wait on tautulli.get_users().
    other_waiter = asyncio.create_task(tautulli.get_users())
    await tautulli_started.wait()

    t0 = time.monotonic()
    decision = await authorise({"plex_user_id": "3003", "username": "kostas"}, "token")
    elapsed = time.monotonic() - t0

    assert decision["allowed"] is True
    assert decision["tautulli_user_id"] is None
    assert decision["reason"] == "shared server access"
    assert elapsed < 0.6
    # Canceling authorise's losing task must NOT cancel the shared cache task.
    assert not tautulli_cancelled
    assert not other_waiter.done()

    tautulli_release.set()
    assert await other_waiter == [{"user_id": "3003"}]


# ---------------------------------------------------------------------------
# 3. End-to-end POST /api/auth/claim tests
# ---------------------------------------------------------------------------


def test_claim_succeeds_under_5s_during_20s_tautulli_and_pulsarr_hang(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, caplog
):
    _setup_claim_env(client, monkeypatch, plex_user_id="4101", configure_pulsarr=True)

    async def hanging_tautulli(_uid: str):
        await asyncio.sleep(20)
        return {"user_id": _uid}

    async def fast_plex(_token: str):
        return [{"clientIdentifier": "machine-hub-1"}]

    async def hanging_pulsarr(_username: str, _uuid: str | None = None):
        await asyncio.sleep(20)
        return {"id": "p-99"}

    monkeypatch.setattr(tautulli, "find_user", hanging_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", fast_plex)
    monkeypatch.setattr(pulsarr, "find_user", hanging_pulsarr)

    t0 = time.monotonic()
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        resp = client.post("/api/auth/claim")
    elapsed = time.monotonic() - t0

    assert resp.status_code == 200
    assert COOKIE_NAME in resp.cookies
    assert resp.json()["username"] == "user-4101"
    assert elapsed < 5.0


def test_claim_returns_structured_502_when_both_tautulli_and_plex_hang(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    assert auth_router.CLAIM_LOGIN_DEADLINE_SECONDS == 12.0
    _setup_claim_env(client, monkeypatch, plex_user_id="4102", configure_pulsarr=False)
    # Tighten deadline for fast test execution while exercising the exact same code path.
    monkeypatch.setattr(auth_router, "CLAIM_LOGIN_DEADLINE_SECONDS", 0.25)

    async def hanging_tautulli(_uid: str):
        await asyncio.sleep(20)
        return {"user_id": _uid}

    async def hanging_plex(_token: str):
        await asyncio.sleep(20)
        return [{"clientIdentifier": "machine-hub-1"}]

    monkeypatch.setattr(tautulli, "find_user", hanging_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", hanging_plex)

    t0 = time.monotonic()
    resp = client.post("/api/auth/claim")
    elapsed = time.monotonic() - t0

    assert resp.status_code == 502
    assert elapsed < 1.5
    body = resp.json()
    assert body["error_code"] == "plex_auth_failed"
    assert "tautulli" in body["detail"].lower()
    assert "plex.tv" in body["detail"].lower()


def test_healthy_claim_populates_tautulli_and_background_pulsarr_mapping(
    client: TestClient, db: Session, monkeypatch: pytest.MonkeyPatch
):
    account = _setup_claim_env(client, monkeypatch, plex_user_id="4103", configure_pulsarr=True)
    pulsarr_calls = 0

    async def ok_tautulli(_uid: str):
        return {"user_id": "4103"}

    async def ok_plex(_token: str):
        return [{"clientIdentifier": "machine-hub-1"}]

    async def ok_pulsarr(_username: str, _uuid: str | None = None):
        nonlocal pulsarr_calls
        pulsarr_calls += 1
        return {"id": "pulsarr-77"}

    monkeypatch.setattr(tautulli, "find_user", ok_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", ok_plex)
    monkeypatch.setattr(pulsarr, "find_user", ok_pulsarr)

    resp = client.post("/api/auth/claim")
    assert resp.status_code == 200
    assert COOKIE_NAME in resp.cookies
    body = resp.json()
    assert body["username"] == "user-4103"
    assert "pulsarr_user_id" not in body
    assert "tautulli_user_id" not in body

    db.expire_all()
    saved = db.exec(select(User).where(User.plex_uuid == account["plex_uuid"])).first()
    assert saved is not None
    assert saved.tautulli_user_id == "4103"
    assert saved.pulsarr_user_id == "pulsarr-77"
    assert pulsarr_calls == 1

    # Second login for the same user already has pulsarr_user_id -> no background lookup.
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(9002, "ABCD"))
    resp2 = client.post("/api/auth/claim")
    assert resp2.status_code == 200
    assert pulsarr_calls == 1
