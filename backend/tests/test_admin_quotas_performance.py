"""Tests for bulk quota caching, bounded Pulsarr fan-out, and short-lived DB sessions."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx
import pytest
import respx
from sqlmodel import Session, select

from app.agent import handlers
from app.agent.handlers import ToolContext
from app.integrations.base import CircuitBreakerOpenError, ServiceClient, ServiceMaintenanceError
from app.integrations.pulsarr import (
    _BULK_FALLBACK_CONCURRENCY,
    PULSARR_BULK_FALLBACK_DEADLINE_SECONDS,
    IntegrationError,
    pulsarr,
)
from app.models import Role, User
from app.routers.admin import admin_quotas
from app.services import admin_ops


def _enable_pulsarr(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-secret-key")


def _seed_linked_users(db: Session, count: int, *, prefix: str = "member") -> list[User]:
    users: list[User] = []
    for i in range(1, count + 1):
        u = User(
            plex_uuid=f"uuid-{prefix}-{i}",
            plex_user_id=f"plex-{prefix}-{i}",
            username=f"{prefix}_{i:02d}",
            pulsarr_user_id=str(i),
            role=Role.USER,
            locale="en",
        )
        db.add(u)
        users.append(u)
    db.commit()
    return users


@pytest.mark.asyncio
@respx.mock
async def test_bulk_quota_cache_order_independent_and_invalidation(monkeypatch: pytest.MonkeyPatch):
    """Same user IDs in different orders hit cache; approval mutations invalidate it."""
    _enable_pulsarr(monkeypatch)

    bulk_route = respx.post("http://pulsarr.test:3003/v1/quota/users/status/bulk").respond(
        json={
            "users": [
                {
                    "userId": 1,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                },
                {
                    "userId": 2,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False},
                },
                {
                    "userId": 3,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 3, "exceeded": False},
                },
            ]
        }
    )
    approve_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/99/approve").respond(
        json={"ok": True}
    )
    reject_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/100/reject").respond(
        json={"ok": True}
    )

    first = await pulsarr.get_bulk_quota_status(["3", "1", "2", "1"])
    second = await pulsarr.get_bulk_quota_status([2, 3, 1])

    assert bulk_route.call_count == 1
    assert set(first.keys()) == {"1", "2", "3"}
    assert second == first

    # Explicit cache clear forces a fresh fetch.
    pulsarr._clear_approval_caches()
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 2

    # approve_request invalidates bulk quota cache.
    await pulsarr.approve_request("99")
    assert approve_route.call_count == 1
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 3

    # reject_request invalidates bulk quota cache.
    await pulsarr.reject_request("100")
    assert reject_route.call_count == 1
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 4


@pytest.mark.asyncio
async def test_bulk_quota_inflight_deduplication_across_concurrent_callers(
    monkeypatch: pytest.MonkeyPatch,
):
    """Concurrent callers with identical user IDs in different orders share one in-flight call."""
    _enable_pulsarr(monkeypatch)
    post_calls = 0

    async def slow_bulk(path: str, **_kwargs: Any) -> dict[str, Any]:
        nonlocal post_calls
        post_calls += 1
        await asyncio.sleep(0.03)
        return {
            "users": [
                {
                    "userId": 1,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                },
                {
                    "userId": 2,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False},
                },
            ]
        }

    monkeypatch.setattr(pulsarr, "post", slow_bulk)

    res_a, res_b = await asyncio.gather(
        pulsarr.get_bulk_quota_status(["2", "1"]),
        pulsarr.get_bulk_quota_status([1, 2, 1]),
    )
    assert post_calls == 1
    assert res_a == res_b
    assert set(res_a.keys()) == {"1", "2"}


@pytest.mark.asyncio
async def test_bulk_quota_does_not_cache_unconfigured_or_empty_failures(
    monkeypatch: pytest.MonkeyPatch,
):
    """Outages fail fast without fallback or caching; 404 fallback raises and does not cache all-failed results."""
    # 1. Unconfigured returns {} without caching.
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    assert await pulsarr.get_bulk_quota_status(["1", "2"]) == {}

    # 2. Configure client; 503, CircuitBreakerOpenError, and ServiceMaintenanceError
    # must raise immediately with zero per-user fallback calls and without caching.
    _enable_pulsarr(monkeypatch)
    fallback_calls = 0

    async def unexpected_fallback(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        nonlocal fallback_calls
        fallback_calls += 1
        return {}

    monkeypatch.setattr(pulsarr, "get_user_limit_summary", unexpected_fallback)

    for exc in (
        IntegrationError("pulsarr", "bulk unavailable", status_code=503),
        CircuitBreakerOpenError("pulsarr", retry_after=30),
        ServiceMaintenanceError("pulsarr"),
    ):
        post_calls = 0

        async def failing_outage_post(path: str, _exc: Exception = exc, **_kwargs: Any) -> Any:
            nonlocal post_calls
            post_calls += 1
            raise _exc

        monkeypatch.setattr(pulsarr, "post", failing_outage_post)

        with pytest.raises(type(exc)):
            await pulsarr.get_bulk_quota_status(["1", "2"])
        with pytest.raises(type(exc)):
            await pulsarr.get_bulk_quota_status(["1", "2"])

        assert post_calls == 2  # Not cached on failure
        assert fallback_calls == 0

    # 3. 404 triggers per-user fallback; when every user fails, raises first error without caching.
    attempts = 0

    async def missing_bulk_post(path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("pulsarr", "bulk endpoint not found", status_code=404)

    async def flaky_summary(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        nonlocal attempts
        attempts += 1
        if attempts <= 2:
            raise IntegrationError("pulsarr", "HTTP 503: transient failure", status_code=503)
        return {
            "movie": {"used": 1, "limit": 5, "exceeded": False, "pending_held": 0},
            "show": None,
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "pending_items": [],
            "watchlist_items": [],
        }

    monkeypatch.setattr(pulsarr, "post", missing_bulk_post)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", flaky_summary)

    # First call: both users raise -> raises IntegrationError and does NOT cache.
    with pytest.raises(IntegrationError) as exc_info:
        await pulsarr.get_bulk_quota_status(["1", "2"])
    assert exc_info.value.status_code == 503
    assert attempts == 2

    # Second call: retries instead of serving a cached empty dict.
    recovered = await pulsarr.get_bulk_quota_status(["1", "2"])
    assert set(recovered.keys()) == {"1", "2"}
    assert attempts == 4


@pytest.mark.asyncio
@respx.mock
async def test_get_user_limit_summary_raises_on_total_failure_and_keeps_partial_and_404(
    monkeypatch: pytest.MonkeyPatch,
):
    """get_user_limit_summary raises when all sub-calls fail, but preserves partial success and 404s."""
    _enable_pulsarr(monkeypatch)

    # 1. Total failure with include_watchlist=True raises.
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/10/status",
        params={"contentType": "movie"},
    ).respond(status_code=503, text="service unavailable")
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/10/status",
        params={"contentType": "show"},
    ).respond(status_code=503, text="service unavailable")
    respx.get("http://pulsarr.test:3003/v1/quota/users/10/pending-held-count").respond(
        status_code=503, text="service unavailable"
    )
    respx.get("http://pulsarr.test:3003/v1/users/10/watchlist").respond(
        status_code=503, text="service unavailable"
    )

    with pytest.raises(IntegrationError) as exc_info:
        await pulsarr.get_user_limit_summary("10", include_watchlist=True)
    assert exc_info.value.status_code == 503

    # 2. Total failure with include_watchlist=False also raises (does not treat skipped watchlist as success).
    pulsarr.breaker.reset()
    with pytest.raises(IntegrationError) as exc_info_no_wl:
        await pulsarr.get_user_limit_summary("10", include_watchlist=False)
    assert exc_info_no_wl.value.status_code == 503

    # 3. Partial failure (movie quota succeeds, others fail) still returns summary.
    pulsarr.breaker.reset()
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/11/status",
        params={"contentType": "movie"},
    ).respond(json={"quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False}})
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/11/status",
        params={"contentType": "show"},
    ).respond(status_code=503)
    respx.get("http://pulsarr.test:3003/v1/quota/users/11/pending-held-count").respond(
        status_code=503
    )
    respx.get("http://pulsarr.test:3003/v1/users/11/watchlist").respond(status_code=503)

    partial = await pulsarr.get_user_limit_summary("11", include_watchlist=True)
    assert partial["movie"]["used"] == 2
    assert partial["show"] is None

    # 4. All 404s (no quota configured) return valid empty-quota dict without raising.
    pulsarr.breaker.reset()
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/12/status",
        params={"contentType": "movie"},
    ).respond(status_code=404)
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/12/status",
        params={"contentType": "show"},
    ).respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/quota/users/12/pending-held-count").respond(
        status_code=404
    )
    respx.get("http://pulsarr.test:3003/v1/users/12/watchlist").respond(status_code=404)

    empty_ok = await pulsarr.get_user_limit_summary("12", include_watchlist=True)
    assert empty_ok["movie"] is None
    assert empty_ok["show"] is None
    assert empty_ok["any_exceeded"] is False


@pytest.mark.asyncio
async def test_bulk_quota_fallback_skips_watchlist_and_caps_concurrency_30_users(
    monkeypatch: pytest.MonkeyPatch,
):
    """Cold fallback for 30 users skips watchlists, runs 3 calls/user, caps concurrency <= 12, and warm cache runs 0 calls."""
    _enable_pulsarr(monkeypatch)
    user_ids = [str(i) for i in range(1, 31)]

    in_flight = 0
    peak_in_flight = 0
    total_http_calls = 0
    watchlist_calls = 0
    bulk_calls = 0

    async def fake_post(path: str, **_kwargs: Any) -> Any:
        nonlocal bulk_calls
        bulk_calls += 1
        raise IntegrationError("pulsarr", "bulk endpoint 404", status_code=404)

    async def fake_get(path: str, params: dict[str, Any] | None = None, **_kwargs: Any) -> Any:
        nonlocal in_flight, peak_in_flight, total_http_calls, watchlist_calls
        if "/watchlist" in path:
            watchlist_calls += 1
        total_http_calls += 1
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            if path.endswith("/pending-held-count"):
                return {"movieCount": 1, "showCount": 0}
            if path.endswith("/status"):
                return {
                    "quotaStatus": {
                        "quotaLimit": 5,
                        "currentUsage": 2,
                        "exceeded": False,
                    }
                }
            return {"data": {"items": []}}
        finally:
            in_flight -= 1

    monkeypatch.setattr(pulsarr, "post", fake_post)
    monkeypatch.setattr(pulsarr, "get", fake_get)

    # Cold fallback for 30 users.
    cold_result = await pulsarr.get_bulk_quota_status(user_ids)

    assert len(cold_result) == 30
    assert bulk_calls == 1
    assert watchlist_calls == 0
    # 30 users * 3 calls/user (movie quota, show quota, pending-held-count) = 90 (down from 120).
    assert total_http_calls == 90
    # At most _BULK_FALLBACK_CONCURRENCY (4) users * 3 calls = 12 concurrent requests (down from 120).
    assert peak_in_flight <= _BULK_FALLBACK_CONCURRENCY * 3
    assert peak_in_flight <= 12

    # Warm cache call issues zero upstream HTTP requests.
    calls_before_warm = total_http_calls
    bulk_before_warm = bulk_calls
    warm_result = await pulsarr.get_bulk_quota_status(list(reversed(user_ids)))
    assert warm_result == cold_result
    assert total_http_calls == calls_before_warm
    assert bulk_calls == bulk_before_warm


@pytest.mark.asyncio
@respx.mock
async def test_get_user_limit_summary_default_still_fetches_watchlist(
    monkeypatch: pytest.MonkeyPatch,
):
    """Single-user callers keeping default include_watchlist=True still receive watchlist data."""
    _enable_pulsarr(monkeypatch)
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "movie"},
    ).respond(json={"quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False}})
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "show"},
    ).respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/quota/users/42/pending-held-count").respond(
        json={"movieCount": 0, "showCount": 0}
    )
    wl_route = respx.get("http://pulsarr.test:3003/v1/users/42/watchlist").respond(
        json={"data": {"items": [{"title": "Arrival", "media_type": "movie", "status": "held"}]}}
    )

    summary = await pulsarr.get_user_limit_summary("42")
    assert wl_route.call_count == 1
    assert len(summary["watchlist_items"]) == 1
    assert len(summary["pending_items"]) == 1


@pytest.mark.asyncio
async def test_admin_quotas_missing_held_pids_bounded_by_semaphore(
    monkeypatch: pytest.MonkeyPatch,
    db: Session,
    owner: User,
):
    """admin_quotas caps concurrent get_pending_held_count calls at admin_ops.MISSING_HELD_CONCURRENCY."""
    _enable_pulsarr(monkeypatch)
    owner.pulsarr_user_id = "999"
    db.add(owner)
    db.commit()
    _seed_linked_users(db, 30, prefix="held")

    # Return bulk payloads that lack movie/show/pending_held so all linked users enter missing_held_pids.
    async def fake_bulk(pids: list[str | int]) -> dict[str, dict[str, Any]]:
        return {str(pid): {"rawStatus": "ok"} for pid in pids}

    in_flight = 0
    peak_in_flight = 0
    calls = 0

    async def fake_held(pid: str) -> dict[str, int]:
        nonlocal in_flight, peak_in_flight, calls
        calls += 1
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            return {"movie": 1, "show": 2}
        finally:
            in_flight -= 1

    monkeypatch.setattr(pulsarr, "get_bulk_quota_status", fake_bulk)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", fake_held)

    result = await admin_quotas(owner)

    assert result["configured"] is True
    assert calls == 31  # 30 seeded users + owner
    assert peak_in_flight <= admin_ops.MISSING_HELD_CONCURRENCY
    assert peak_in_flight >= 2  # confirms concurrent execution up to semaphore bound
    for entry in result["users"]:
        assert entry["pending_held"] == {"movie": 1, "show": 2}


@pytest.mark.asyncio
async def test_admin_quotas_releases_sqlite_session_before_upstream_awaits_and_persists_mappings(
    monkeypatch: pytest.MonkeyPatch,
    db: Session,
    owner: User,
):
    """admin_quotas holds zero open SQLite sessions while awaiting Pulsarr calls."""
    _enable_pulsarr(monkeypatch)
    # Create one unmapped user and one already-mapped user.
    unmapped_user = User(
        plex_uuid="uuid-unmapped-1",
        plex_user_id="plex-unmapped-1",
        username="maria",
        pulsarr_user_id=None,
        role=Role.USER,
        locale="en",
    )
    mapped_user = User(
        plex_uuid="uuid-mapped-1",
        plex_user_id="plex-mapped-1",
        username="kostas",
        pulsarr_user_id="20",
        role=Role.USER,
        locale="en",
    )
    owner.pulsarr_user_id = "1"
    db.add(owner)
    db.add(unmapped_user)
    db.add(mapped_user)
    db.commit()

    active_sessions = 0
    sessions_seen_during_upstream: dict[str, int] = {}
    real_session_cls = admin_ops.Session

    class TrackingSession(real_session_cls):
        def __enter__(self):
            nonlocal active_sessions
            active_sessions += 1
            return super().__enter__()

        def __exit__(self, exc_type, exc_val, exc_tb):
            nonlocal active_sessions
            try:
                return super().__exit__(exc_type, exc_val, exc_tb)
            finally:
                active_sessions -= 1

    monkeypatch.setattr(admin_ops, "Session", TrackingSession)

    async def fake_list_users() -> list[dict[str, Any]]:
        sessions_seen_during_upstream["list_users"] = active_sessions
        return [{"id": 10, "username": "maria", "plex_uuid": "uuid-unmapped-1"}]

    async def fake_bulk(pids: list[str | int]) -> dict[str, dict[str, Any]]:
        sessions_seen_during_upstream["get_bulk_quota_status"] = active_sessions
        # Omit movie/show/pending_held for "20" to trigger get_pending_held_count too.
        return {
            "1": {"movie": {"used": 0, "limit": 5, "exceeded": False, "pending_held": 0}, "show": None},
            "10": {"movie": {"used": 2, "limit": 5, "exceeded": False, "pending_held": 1}, "show": None},
            "20": {"rawStatus": "ok"},
        }

    async def fake_held(pid: str) -> dict[str, int]:
        sessions_seen_during_upstream["get_pending_held_count"] = active_sessions
        return {"movie": 0, "show": 1}

    monkeypatch.setattr(pulsarr, "list_users", fake_list_users)
    monkeypatch.setattr(pulsarr, "get_bulk_quota_status", fake_bulk)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", fake_held)

    res = await admin_quotas(owner)

    assert active_sessions == 0
    assert sessions_seen_during_upstream == {
        "list_users": 0,
        "get_bulk_quota_status": 0,
        "get_pending_held_count": 0,
    }
    assert res["configured"] is True

    # Confirm lazy pulsarr_user_id mapping was persisted to SQLite.
    db.expire_all()
    persisted = db.exec(select(User).where(User.username == "maria")).one()
    assert persisted.pulsarr_user_id == "10"

    # Confirm admin_get_all_quotas chat tool works end-to-end with real admin_quotas.
    tool_res = await handlers.admin_get_all_quotas(ToolContext(user=owner, session=db))
    assert tool_res["configured"] is True
    assert tool_res["_widgets"][0]["kind"] == "admin_quotas"
    assert any(u["username"] == "maria" for u in tool_res["users"])


@respx.mock
def test_http_admin_quotas_endpoint_uses_bulk_cache(
    monkeypatch: pytest.MonkeyPatch,
    as_owner,
    db: Session,
    owner: User,
):
    """Repeated GET /api/admin/quotas calls within TTL issue zero additional Pulsarr HTTP calls."""
    _enable_pulsarr(monkeypatch)
    owner.pulsarr_user_id = "1"
    db.add(owner)
    db.commit()
    _seed_linked_users(db, 3, prefix="http")

    bulk_route = respx.post("http://pulsarr.test:3003/v1/quota/users/status/bulk").respond(
        json={
            "users": [
                {
                    "userId": i,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                }
                for i in (1, 2, 3)
            ]
        }
    )

    resp1 = as_owner.get("/api/admin/quotas")
    resp2 = as_owner.get("/api/admin/quotas")

    assert resp1.status_code == 200
    assert resp2.status_code == 200
    assert resp1.json() == resp2.json()
    assert bulk_route.call_count == 1


@pytest.mark.asyncio
async def test_service_client_request_forwards_deadline_to_send(
    monkeypatch: pytest.MonkeyPatch,
):
    """ServiceClient.request forwards explicit deadline to _send and rejects expired deadlines."""
    client = ServiceClient("http://service.test:8080")
    client.name = "testsvc"

    seen_deadlines: list[float | None] = []
    real_send = client._send

    async def spy_send(method: str, url: str, *, deadline: float | None = None, **kwargs: Any):
        seen_deadlines.append(deadline)
        return await real_send(method, url, deadline=deadline, **kwargs)

    monkeypatch.setattr(client, "_send", spy_send)

    # An already-expired deadline fails immediately with IntegrationError before hitting HTTP.
    expired = time.monotonic() - 1.0
    with pytest.raises(IntegrationError, match="deadline exceeded"):
        await client.request("GET", "/v1/ping", deadline=expired)
    assert seen_deadlines == [expired]

    # A future deadline is forwarded through to _send on successful requests.
    future = time.monotonic() + 30.0
    with respx.mock:
        route = respx.get("http://service.test:8080/v1/ping").respond(json={"ok": True})
        data = await client.request("GET", "/v1/ping", deadline=future)
    assert data == {"ok": True}
    assert route.call_count == 1
    assert seen_deadlines == [expired, future]


@pytest.mark.asyncio
async def test_pulsarr_bulk_fallback_enforces_shared_deadline_and_does_not_cache_partial(
    monkeypatch: pytest.MonkeyPatch,
):
    """Per-user fallback inherits a shared 12s deadline via ContextVar and aborts without caching."""
    assert PULSARR_BULK_FALLBACK_DEADLINE_SECONDS == 12.0
    _enable_pulsarr(monkeypatch)
    monkeypatch.setattr("app.integrations.pulsarr._BULK_FALLBACK_CONCURRENCY", 1)
    monkeypatch.setattr("app.integrations.pulsarr.PULSARR_BULK_FALLBACK_DEADLINE_SECONDS", 0.08)

    seen_deadlines: list[float | None] = []
    seen_paths: list[str] = []

    async def fake_send(
        method: str,
        url: str,
        *,
        deadline: float | None = None,
        **kwargs: Any,
    ) -> httpx.Response:
        seen_deadlines.append(deadline)
        seen_paths.append(url)
        if url.endswith("/v1/quota/users/status/bulk"):
            return httpx.Response(404, text="not found")
        # User 1 succeeds fast; user 2 exceeds the shared 80ms budget.
        if "/users/1/" in url:
            await asyncio.sleep(0.01)
        else:
            await asyncio.sleep(0.12)
        if url.endswith("/pending-held-count"):
            return httpx.Response(200, json={"movieCount": 0, "showCount": 0})
        return httpx.Response(
            200,
            json={"quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False}},
        )

    monkeypatch.setattr(pulsarr, "_send", fake_send)

    with pytest.raises(IntegrationError, match="deadline exceeded"):
        await pulsarr.get_bulk_quota_status(["1", "2", "3", "4"])

    # Nested get_quota_status and get_pending_held_count inherited the exact same monotonic deadline.
    assert len(seen_deadlines) >= 4
    assert all(d is not None for d in seen_deadlines)
    assert len(set(seen_deadlines)) == 1
    # Users 3 and 4 were skipped once the shared deadline expired.
    assert not any("/users/3/" in p or "/users/4/" in p for p in seen_paths)
    # Truncated fallback map must NOT be cached.
    assert not pulsarr._get_bulk_quota_status_cached.cache_has(pulsarr, ("1", "2", "3", "4"))


@pytest.mark.asyncio
async def test_admin_quotas_propagates_degraded_on_mid_batch_abort_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
    db: Session,
    owner: User,
):
    """Mid-batch breaker abort in fallback surfaces degraded['pulsarr'], skips held fan-out, and does not poison cache."""
    _enable_pulsarr(monkeypatch)
    monkeypatch.setattr("app.integrations.pulsarr._BULK_FALLBACK_CONCURRENCY", 1)
    owner.pulsarr_user_id = "1"
    db.add(owner)
    db.commit()
    _seed_linked_users(db, 3, prefix="abort")
    # Update seeded users to distinct IDs 2, 3, 4 (owner is 1).
    seeded = db.exec(select(User).where(User.username.like("abort_%")).order_by(User.username)).all()
    for idx, user in enumerate(seeded, start=2):
        user.pulsarr_user_id = str(idx)
        db.add(user)
    db.commit()

    async def missing_bulk(_path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("pulsarr", "HTTP 404: not found", status_code=404)

    fail_mid_batch = True

    async def fake_limit(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        if fail_mid_batch and uid == "2":
            raise CircuitBreakerOpenError("pulsarr", retry_after=20)
        return {
            "movie": {"used": 1, "limit": 5, "exceeded": False, "pending_held": 0},
            "show": None,
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "pending_items": [],
            "watchlist_items": [],
        }

    held_calls = 0

    async def unexpected_held(uid: str) -> dict[str, int]:
        nonlocal held_calls
        held_calls += 1
        return {"movie": 0, "show": 0}

    monkeypatch.setattr(pulsarr, "post", missing_bulk)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", unexpected_held)

    degraded_res = await admin_ops.get_quotas()
    assert degraded_res["configured"] is True
    assert "pulsarr" in degraded_res["degraded"]
    assert degraded_res.get("circuit_breaker_open") is True
    assert degraded_res.get("retry_after") == 20
    # bulk_failed short-circuits get_pending_held_count fan-out.
    assert held_calls == 0

    # Once Pulsarr recovers, the next call succeeds with all 4 users (no 30s stale partial cache).
    fail_mid_batch = False
    healthy_res = await admin_ops.get_quotas()
    assert healthy_res["degraded"] == {}
    assert "circuit_breaker_open" not in healthy_res
    assert len(healthy_res["users"]) == 4
    assert all(u["quota"] is not None for u in healthy_res["users"])

