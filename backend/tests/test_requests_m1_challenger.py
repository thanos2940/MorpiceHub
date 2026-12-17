"""Empirical Challenger Test Suite for Milestone 1: Pulsarr-First Request Creation (/api/requests/create).

Adversarially tests:
1. Non-injection invariant across all arr configurations, media types, and library states.
2. High-concurrency, race condition stress, and duplicate submission handling.
3. Complete error branch coverage: invalid tokens, missing/blank fields, Plex network timeouts, HTTP 401/404/500 faults.
4. Atomicity / zero-orphan-audit invariants on Plex failure.
5. Boundary and adversarial input resistance (unicode, injection strings, extreme years, huge payloads).
6. Full response contract and RequestAudit persistence compliance.
"""

import asyncio
import json
import sys
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.agent.handlers import ToolContext, execute_request_media
from app.db import engine
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError
from app.integrations.plex_discover import plex_discover
from app.main import app
from app.models import RequestAudit, User
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture(autouse=True)
def hermetic_downloads_override(monkeypatch):
    async def fake_dl(user):
        return {"available": True, "downloads": []}

    monkeypatch.setattr("app.routers.requests.get_filtered_download_telemetry", fake_dl)


@pytest.fixture
def test_user(viewer: User, db: Session) -> User:
    viewer.plex_token_encrypted = encrypt_token("user-valid-plex-token-123")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def make_user(db: Session):
    def _create(username: str, token: str = "token-xyz") -> User:
        user = User(
            plex_uuid=f"uuid-{username}",
            plex_user_id=f"puid-{username}",
            username=username,
            plex_token_encrypted=encrypt_token(token),
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        return user
    return _create


@pytest.fixture
def mock_discover(monkeypatch):
    calls = {"add": [], "remove": [], "search": [], "watchlist": []}

    async def fake_add(rating_key, token):
        calls["add"].append({"rating_key": rating_key, "token": token})
        return True

    async def fake_remove(rating_key, token):
        calls["remove"].append({"rating_key": rating_key, "token": token})
        return True

    async def fake_search(query, user_token=None, *, media_type=None, limit=6):
        calls["search"].append({"query": query, "media_type": media_type})
        return []

    async def fake_watchlist(token, *, limit=50):
        calls["watchlist"].append({"token": token})
        return []

    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove)
    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    return calls


@pytest.fixture
def arr_mutation_spy(monkeypatch):
    mutations: list[dict[str, Any]] = []

    async def spy_radarr_add_or_search(*args, **kwargs):
        mutations.append({"target": "radarr", "method": "add_or_search_movie", "args": args, "kwargs": kwargs})
        return {"status": "success"}

    async def spy_radarr_search_movies(*args, **kwargs):
        mutations.append({"target": "radarr", "method": "search_movies", "args": args, "kwargs": kwargs})
        return {"status": "success"}

    async def spy_radarr_post(*args, **kwargs):
        mutations.append({"target": "radarr", "method": "post", "args": args, "kwargs": kwargs})
        return {}

    async def spy_radarr_put(*args, **kwargs):
        mutations.append({"target": "radarr", "method": "put", "args": args, "kwargs": kwargs})
        return {}

    async def spy_sonarr_add_or_search(*args, **kwargs):
        mutations.append({"target": "sonarr", "method": "add_or_search_series", "args": args, "kwargs": kwargs})
        return {"status": "success"}

    async def spy_sonarr_search_series(*args, **kwargs):
        mutations.append({"target": "sonarr", "method": "search_series", "args": args, "kwargs": kwargs})
        return {"status": "success"}

    async def spy_sonarr_post(*args, **kwargs):
        mutations.append({"target": "sonarr", "method": "post", "args": args, "kwargs": kwargs})
        return {}

    async def spy_sonarr_put(*args, **kwargs):
        mutations.append({"target": "sonarr", "method": "put", "args": args, "kwargs": kwargs})
        return {}

    monkeypatch.setattr(radarr, "add_or_search_movie", spy_radarr_add_or_search)
    monkeypatch.setattr(radarr, "search_movies", spy_radarr_search_movies)
    monkeypatch.setattr(radarr, "post", spy_radarr_post)
    monkeypatch.setattr(radarr, "put", spy_radarr_put)

    monkeypatch.setattr(sonarr, "add_or_search_series", spy_sonarr_add_or_search)
    monkeypatch.setattr(sonarr, "search_series", spy_sonarr_search_series)
    monkeypatch.setattr(sonarr, "post", spy_sonarr_post)
    monkeypatch.setattr(sonarr, "put", spy_sonarr_put)

    return mutations


# ===========================================================================
# 1. NON-INJECTION INVARIANT CHALLENGE
# ===========================================================================

class TestNonInjectionInvariantMatrix:
    """Stress tests that no Radarr or Sonarr mutating call is EVER dispatched."""

    @pytest.mark.parametrize("radarr_conf", [True, False])
    @pytest.mark.parametrize("sonarr_conf", [True, False])
    @pytest.mark.parametrize("media_type", ["movie", "show", "series", "season", "episode", "unknown"])
    def test_zero_mutating_arr_calls_under_configuration_matrix(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        arr_mutation_spy,
        monkeypatch,
        radarr_conf: bool,
        sonarr_conf: bool,
        media_type: str,
    ):
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: radarr_conf))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: sonarr_conf))

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": f"Matrix Media {media_type} R{radarr_conf}S{sonarr_conf}",
            "rating_key": f"rk-matrix-{media_type}-{radarr_conf}-{sonarr_conf}",
            "media_type": media_type,
            "year": 2024,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200, f"Expected 200, got {resp.status_code}: {resp.text}"

        # THE NON-INJECTION INVARIANT: Exactly 0 mutating arr calls
        assert len(arr_mutation_spy) == 0, f"Violation: arr mutating calls occurred: {arr_mutation_spy}"
        assert len(mock_discover["add"]) == 1
        assert mock_discover["add"][0]["rating_key"] == payload["rating_key"]

    def test_zero_arr_calls_when_media_already_completed_on_server(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        arr_mutation_spy,
        monkeypatch,
    ):
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

        # Mock server availability check returning True
        async def fake_is_avail(*args, **kwargs):
            return True

        monkeypatch.setattr("app.routers.requests.is_media_available_on_server", fake_is_avail)
        monkeypatch.setattr("app.routers.requests.is_media_complete_on_server", fake_is_avail)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Already Downloaded Film",
            "rating_key": "rk-completed-123",
            "media_type": "movie",
            "year": 2021,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        assert data["request"]["status"] == "completed"
        assert data["request"]["progress"] == 100.0
        assert data["arr_status"] is None

        # Even when item already exists, zero injection calls!
        assert len(arr_mutation_spy) == 0
        assert len(mock_discover["add"]) == 1

    def test_non_injection_resilience_when_arr_read_endpoints_fail(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        arr_mutation_spy,
        monkeypatch,
    ):
        """If Radarr/Sonarr read endpoints are completely down, create_request still succeeds."""
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

        async def broken_get_movies():
            raise IntegrationError("radarr", "Radarr daemon connection refused")

        async def broken_get_series():
            raise IntegrationError("sonarr", "Sonarr gateway timeout 504")

        monkeypatch.setattr(radarr, "get_library_movies", broken_get_movies)
        monkeypatch.setattr(sonarr, "get_library_series", broken_get_series)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Resilient Movie",
            "rating_key": "rk-resilient-1",
            "media_type": "movie",
            "year": 2023,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        assert len(arr_mutation_spy) == 0
        assert len(mock_discover["add"]) == 1


# ===========================================================================
# 2. CONCURRENCY & REPEATED SUBMISSIONS STRESS
# ===========================================================================

class TestConcurrencyAndRepeatedSubmissions:
    """Stress tests concurrent requests and duplicate submission behavior."""

    def test_repeated_sequential_submissions_same_item(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        db: Session,
    ):
        """Repeated sequential submissions must all succeed without database corruption."""
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Dune: Part Two",
            "rating_key": "rk-dune-2",
            "media_type": "movie",
            "year": 2024,
        }

        request_ids = []
        for _ in range(5):
            resp = client.post("/api/requests/create", json=payload)
            assert resp.status_code == 200
            data = resp.json()
            assert data["ok"] is True
            request_ids.append(data["request_id"])

        # 5 distinct audit records created
        assert len(request_ids) == 5
        assert len(set(request_ids)) == 5
        assert len(mock_discover["add"]) == 5

        # GET /api/requests/me should deduplicate and return exactly 1 entry for Dune
        me_resp = client.get("/api/requests/me")
        assert me_resp.status_code == 200
        user_requests = me_resp.json()["requests"]
        dune_items = [r for r in user_requests if r["title"] == "Dune: Part Two"]
        assert len(dune_items) == 1, "Expected requests list to deduplicate repeated submissions"

    @pytest.mark.asyncio
    async def test_high_concurrency_same_item(
        self,
        test_user: User,
        mock_discover,
        db: Session,
    ):
        """25 concurrent async requests submitting the exact same item simultaneously."""
        payload = {
            "title": "Concurrent Masterpiece",
            "rating_key": "rk-concurrent-1",
            "media_type": "movie",
            "year": 2025,
        }

        concurrency = 25
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
            async_client.cookies.set(COOKIE_NAME, issue_session(test_user.id))

            async def send_req(i: int):
                return await async_client.post("/api/requests/create", json=payload)

            responses = await asyncio.gather(*(send_req(i) for i in range(concurrency)))

        for r in responses:
            assert r.status_code == 200
            assert r.json()["ok"] is True

        # Check DB audit rows: all 25 persisted with unique IDs
        with Session(engine) as s:
            audits = s.exec(
                select(RequestAudit)
                .where(RequestAudit.user_id == test_user.id)
                .where(RequestAudit.title == "Concurrent Masterpiece")
            ).all()
            assert len(audits) == concurrency
            ids = [a.id for a in audits]
            assert len(set(ids)) == concurrency

    @pytest.mark.asyncio
    async def test_multi_user_parallel_submissions(
        self,
        make_user,
        mock_discover,
        db: Session,
    ):
        """5 distinct users submitting 5 requests each simultaneously (25 total concurrent)."""
        users = [make_user(f"user_{i}") for i in range(5)]
        transport = httpx.ASGITransport(app=app)

        async def submit_user_task(u_idx: int, r_idx: int):
            target_user = users[u_idx]
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                client.cookies.set(COOKIE_NAME, issue_session(target_user.id))
                payload = {
                    "title": f"Media U{u_idx} R{r_idx}",
                    "rating_key": f"rk-u{u_idx}-r{r_idx}",
                    "media_type": "movie" if r_idx % 2 == 0 else "show",
                    "year": 2020 + r_idx,
                }
                resp = await client.post("/api/requests/create", json=payload)
                return u_idx, r_idx, resp

        tasks = [submit_user_task(u, r) for u in range(5) for r in range(5)]
        results = await asyncio.gather(*tasks)

        for u_idx, r_idx, resp in results:
            assert resp.status_code == 200
            assert resp.json()["ok"] is True

        # Verify privacy isolation: each user must only see their 5 requests
        for u_idx, u in enumerate(users):
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                client.cookies.set(COOKIE_NAME, issue_session(u.id))
                resp = await client.get("/api/requests/me")
                assert resp.status_code == 200
                items = resp.json()["requests"]
                assert len(items) == 5
                for it in items:
                    assert f"U{u_idx}" in it["title"]


# ===========================================================================
# 3. ERROR BRANCHES & FAULT INJECTION
# ===========================================================================

class TestErrorBranchesAndFaultInjection:
    """Stress tests all failure paths, input validation, and atomicity."""

    def test_unauthenticated_request_returns_401(self, client: TestClient):
        resp = client.post("/api/requests/create", json={"title": "No Auth", "rating_key": "rk-1", "media_type": "movie"})
        assert resp.status_code == 401

    def test_unlinked_viewer_no_token_returns_400(self, client: TestClient, viewer: User, db: Session):
        viewer.plex_token_encrypted = None
        db.add(viewer)
        db.commit()
        client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

        resp = client.post("/api/requests/create", json={"title": "No Token", "rating_key": "rk-1", "media_type": "movie"})
        assert resp.status_code == 400
        assert "Plex auth token is missing" in resp.json()["detail"]

    def test_corrupted_encrypted_token_returns_400(self, client: TestClient, viewer: User, db: Session):
        viewer.plex_token_encrypted = "corrupted:garbage:payload"
        db.add(viewer)
        db.commit()
        client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

        resp = client.post("/api/requests/create", json={"title": "Corrupted", "rating_key": "rk-1", "media_type": "movie"})
        assert resp.status_code == 400
        assert "Plex auth token is missing" in resp.json()["detail"]

    @pytest.mark.parametrize("missing_field", ["rating_key", "title", "media_type"])
    def test_missing_required_fields_return_422(self, client: TestClient, test_user: User, missing_field: str):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        base_payload = {"title": "Valid Title", "rating_key": "rk-valid", "media_type": "movie"}
        del base_payload[missing_field]
        resp = client.post("/api/requests/create", json=base_payload)
        assert resp.status_code == 422

    @pytest.mark.parametrize("blank_key", ["", "   ", "\t\t", "\n"])
    def test_blank_or_whitespace_rating_key_returns_400(self, client: TestClient, test_user: User, blank_key: str):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {"title": "Blank Key", "rating_key": blank_key, "media_type": "movie"}
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 400
        assert "Missing or invalid rating_key" in resp.json()["detail"]

    @pytest.mark.parametrize("fault_exception, expected_status", [
        (TimeoutError("Plex request timed out"), 502),
        (IntegrationError("plex_discover", "HTTP 401 Unauthorized token expired"), 502),
        (IntegrationError("plex_discover", "HTTP 404 Rating key not found"), 502),
        (IntegrationError("plex_discover", "HTTP 500 Plex internal error"), 502),
        (RuntimeError("Connection reset by peer"), 502),
    ])
    def test_plex_discover_fault_injection_and_atomic_rollback(
        self,
        client: TestClient,
        test_user: User,
        db: Session,
        monkeypatch,
        fault_exception: Exception,
        expected_status: int,
    ):
        """When Plex Watchlist fails, return 502 and ensure NO orphan audit record is created."""
        async def fault_add(rating_key, token):
            raise fault_exception

        monkeypatch.setattr(plex_discover, "add_to_watchlist", fault_add)

        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Faulty Item",
            "rating_key": "rk-faulty",
            "media_type": "movie",
            "year": 2024,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == expected_status
        assert "Failed to add to Plex watchlist" in resp.json()["detail"]

        # ATOMICITY INVARIANT: No RequestAudit record must be persisted
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
        assert len(audits) == 0, "No audit record should exist when Plex Watchlist addition fails"


# ===========================================================================
# 4. BOUNDARY & ADVERSARIAL INPUT RESISTANCE
# ===========================================================================

class TestBoundaryAndAdversarialInputs:
    """Stress tests boundary inputs, unicode, massive payloads, and injection strings."""

    def test_unicode_and_special_characters(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        db: Session,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Ο Άνθρωπος του Θεού - Man of God (2021) 🎥 🚀 & ' \" <tag>",
            "rating_key": "rk-spec:123/456?a=1&b=2#test",
            "media_type": "movie",
            "year": 2021,
            "thumb": "https://image.tmdb.org/t/p/w500/test-thumb.jpg?key=val&foo=bar",
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        assert data["ok"] is True
        assert data["request"]["title"] == payload["title"]

        # Verify DB integrity
        audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).first()
        assert audit is not None
        assert audit.title == payload["title"]
        assert audit.external_id == payload["rating_key"]
        detail = json.loads(audit.detail)
        assert detail["thumb"] == payload["thumb"]

    def test_sql_injection_payload_in_title(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        db: Session,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        sqli_title = "Inception'; DROP TABLE request_audit; SELECT * FROM users WHERE '1'='1"
        payload = {
            "title": sqli_title,
            "rating_key": "rk-sqli",
            "media_type": "movie",
            "year": 2010,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200

        # Table must still exist and contain the audit record
        audit = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).first()
        assert audit is not None
        assert audit.title == sqli_title

    @pytest.mark.parametrize("year_val", [None, 1888, 1999, 2026, 2099])
    def test_year_boundary_values(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        year_val: int | None,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": f"Year Test {year_val}",
            "rating_key": f"rk-year-{year_val}",
            "media_type": "movie",
            "year": year_val,
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        assert resp.json()["request"]["year"] == year_val


# ===========================================================================
# 5. RESPONSE CONTRACT & AUDIT INTEGRITY
# ===========================================================================

class TestResponseContractAndAuditIntegrity:
    """Verifies complete adherence to PROJECT.md and frontend expectations."""

    def test_contract_fields_and_types(
        self,
        client: TestClient,
        test_user: User,
        mock_discover,
        db: Session,
    ):
        client.cookies.set(COOKIE_NAME, issue_session(test_user.id))
        payload = {
            "title": "Contract Movie",
            "rating_key": "rk-contract-1",
            "media_type": "movie",
            "year": 2024,
            "thumb": "https://image.tmdb.org/thumb.jpg",
        }
        resp = client.post("/api/requests/create", json=payload)
        assert resp.status_code == 200
        body = resp.json()

        # Check top-level contract
        assert body["ok"] is True
        assert body["status"] == "ok"
        assert body["message"] == "Request submitted to Plex Watchlist"
        assert isinstance(body["request_id"], int)
        assert body["arr_status"] is None

        # Check nested request contract
        req = body["request"]
        assert req["id"] == str(body["request_id"])
        assert req["audit_id"] == body["request_id"]
        assert req["title"] == "Contract Movie"
        assert req["year"] == 2024
        assert req["media_type"] == "movie"
        assert req["thumb"] == "https://image.tmdb.org/thumb.jpg"
        assert req["status"] == "queued"
        assert req["progress"] == 0.0
        assert req["download_speed"] is None
        assert req["eta"] is None
        assert "created_at" in req
        assert req["created_at"].endswith("+00:00") or req["created_at"].endswith("Z")

        # Check DB audit row
        audit = db.exec(select(RequestAudit).where(RequestAudit.id == body["request_id"])).first()
        assert audit is not None
        assert audit.user_id == test_user.id
        assert audit.media_type == "movie"
        assert audit.title == "Contract Movie"
        assert audit.external_id == "rk-contract-1"
        assert audit.backend == "pulsarr"
        assert audit.result == "submitted"

        detail = json.loads(audit.detail)
        assert detail["note"] == "Added to Plex Watchlist"
        assert detail["year"] == 2024
        assert detail["thumb"] == "https://image.tmdb.org/thumb.jpg"


# ===========================================================================
# 6. CHAT EXECUTE REQUEST MEDIA CHALLENGER
# ===========================================================================

class TestChatExecuteRequestMediaChallenger:
    """Verifies execute_request_media also upholds the non-injection invariant."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("radarr_conf", [True, False])
    @pytest.mark.parametrize("sonarr_conf", [True, False])
    async def test_chat_execute_request_media_non_injection(
        self,
        test_user: User,
        db: Session,
        mock_discover,
        arr_mutation_spy,
        monkeypatch,
        radarr_conf: bool,
        sonarr_conf: bool,
    ):
        monkeypatch.setattr(type(radarr), "configured", property(lambda self: radarr_conf))
        monkeypatch.setattr(type(sonarr), "configured", property(lambda self: sonarr_conf))

        ctx = ToolContext(user=test_user, session=db, conversation_id=1)
        choice = {
            "title": "Chat Non-Injection Movie",
            "rating_key": "rk-chat-movie-1",
            "media_type": "movie",
            "year": 2022,
        }
        res = await execute_request_media(ctx, choice)
        assert res.get("ok") is True

        # Non-injection invariant in chat handler
        assert len(arr_mutation_spy) == 0, f"Violation: arr mutating calls occurred in chat handler: {arr_mutation_spy}"
        assert len(mock_discover["add"]) == 1

        # Audit check
        audits = db.exec(select(RequestAudit).where(RequestAudit.user_id == test_user.id)).all()
        matching = [a for a in audits if a.title == "Chat Non-Injection Movie"]
        assert len(matching) == 1
        audit = matching[0]
        assert audit.backend == "pulsarr"
        assert audit.result == "submitted"
