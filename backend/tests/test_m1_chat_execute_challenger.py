"""Empirical Challenger Test Suite for Milestone 1: Chat Confirmation & Request Pipeline.

Adversarially tests execute_request_media and execute_confirmation across:
1. Multiple media types (movie, show, series, season, episode, anime, unexpected types, None, "").
2. Zero Arr calls honeytrap across all radarr and sonarr methods.
3. RequestAudit integrity (backend="pulsarr", result="submitted", JSON detail with year/thumb).
4. Error resilience when plex_discover raises IntegrationError (audit result="error", zero Arr calls).
5. Token and authorization boundary conditions (unlinked viewer, missing rating_key).
6. End-to-end execute_confirmation lifecycle, token replay defense, token retention on error.
7. Bilingual response verification (EL / EN).
"""

import asyncio
import json
import sys

import pytest
from sqlmodel import select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.agent import loop as loop_module
from app.agent.handlers import ToolContext, execute_request_media
from app.agent.loop import execute_confirmation
from app.integrations.arr import radarr, sonarr
from app.integrations.plex_discover import IntegrationError, plex_discover
from app.models import RequestAudit
from app.security import encrypt_token


@pytest.fixture
def linked_viewer(viewer, db):
    viewer.plex_token_encrypted = encrypt_token("plex-token-challenger-xyz")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


@pytest.fixture
def arr_honeytrap(monkeypatch):
    """Monitors and intercepts any call to any method on radarr or sonarr."""
    intercepted_calls: list[tuple[str, str, tuple, dict]] = []

    def make_spy(client_name: str, method_name: str):
        async def spy_method(*args, **kwargs):
            intercepted_calls.append((client_name, method_name, args, kwargs))
            return {"status": "spy_intercepted", "message": "should not be called"}
        return spy_method

    target_methods = [
        "add_or_search_movie",
        "add_or_search_series",
        "lookup",
        "describe",
        "get_library_movies",
        "get_library_series",
        "get_by_external_id",
        "post_command",
        "get_queue",
        "get_tags",
        "create_tag",
        "search_movie",
        "search_series",
    ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    for method in target_methods:
        if hasattr(radarr, method):
            monkeypatch.setattr(radarr, method, make_spy("radarr", method))
        if hasattr(sonarr, method):
            monkeypatch.setattr(sonarr, method, make_spy("sonarr", method))

    return intercepted_calls


@pytest.fixture
def stub_discover(monkeypatch):
    calls: list[tuple] = []

    async def fake_search(query, token, *, media_type=None, limit=6):
        calls.append(("search", query, token))
        return [
            {
                "title": "Challenger Movie",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-chal-movie",
                "guid": "plex://movie/chal-movie",
                "thumb": "https://img.plex/movie.jpg",
            }
        ]

    async def fake_add(rating_key, token):
        calls.append(("add_to_watchlist", rating_key, token))
        return True

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)
    return calls


# ==============================================================================
# Challenge 1: Multi-Media Types & Zero Arr Calls Matrix
# ==============================================================================

@pytest.mark.parametrize(
    "media_type, expected_audit_type",
    [
        ("movie", "movie"),
        ("show", "show"),
        ("series", "series"),
        ("season", "season"),
        ("episode", "episode"),
        ("anime", "anime"),
        ("documentary", "documentary"),
        ("", "movie"),       # Empty string falls back to "movie"
        (None, "movie"),     # None falls back to "movie"
    ],
)
async def test_execute_request_media_across_media_types_has_zero_arr_calls(
    linked_viewer, db, stub_discover, arr_honeytrap, media_type, expected_audit_type
):
    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=101)
    choice = {
        "title": f"Test Title for {media_type}",
        "rating_key": f"rk-{media_type}",
        "year": 2023,
        "thumb": f"https://example.com/{media_type}.jpg",
    }
    if media_type is not None:
        choice["media_type"] = media_type

    res = await execute_request_media(ctx, choice)

    # 1. Output correctness
    assert res["ok"] is True
    assert res["title"] == f"Test Title for {media_type}"
    assert "watchlist" in res["message"].lower() or "watchlist" in res["message"]

    # 2. Plex discover called with rating_key and token
    assert ("add_to_watchlist", f"rk-{media_type}", "plex-token-challenger-xyz") in stub_discover

    # 3. Arr honeytrap MUST be completely empty (zero calls)
    assert len(arr_honeytrap) == 0, f"Arr was invoked for media_type={media_type}: {arr_honeytrap}"

    # 4. RequestAudit entry verification
    audit = db.exec(
        select(RequestAudit).where(
            RequestAudit.user_id == linked_viewer.id,
            RequestAudit.external_id == f"rk-{media_type}",
        )
    ).first()

    assert audit is not None
    assert audit.backend == "pulsarr", f"Expected backend='pulsarr', got '{audit.backend}'"
    assert audit.result == "submitted"
    assert audit.media_type == expected_audit_type
    assert audit.title == f"Test Title for {media_type}"

    # 5. Detail JSON verification
    detail = json.loads(audit.detail)
    assert detail["year"] == 2023
    assert detail["thumb"] == f"https://example.com/{media_type}.jpg"


# ==============================================================================
# Challenge 2: RequestAudit Detail Edge Cases & Serialization
# ==============================================================================

async def test_audit_detail_both_year_and_thumb(linked_viewer, db, stub_discover, arr_honeytrap):
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Dune: Part Two",
        "rating_key": "rk-dune-2",
        "media_type": "movie",
        "year": 2024,
        "thumb": "https://img.tmdb.org/p/w500/dune2.jpg",
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-dune-2")
    ).first()
    assert audit is not None
    detail = json.loads(audit.detail)
    assert detail == {"year": 2024, "thumb": "https://img.tmdb.org/p/w500/dune2.jpg"}
    assert len(arr_honeytrap) == 0


async def test_audit_detail_only_year(linked_viewer, db, stub_discover, arr_honeytrap):
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Severance",
        "rating_key": "rk-sev",
        "media_type": "series",
        "year": 2022,
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-sev")
    ).first()
    assert audit is not None
    detail = json.loads(audit.detail)
    assert detail == {"year": 2022}
    assert "thumb" not in detail
    assert len(arr_honeytrap) == 0


async def test_audit_detail_only_thumb(linked_viewer, db, stub_discover, arr_honeytrap):
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Fallout",
        "rating_key": "rk-fallout",
        "media_type": "show",
        "thumb": "https://img.plex/fallout.jpg",
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-fallout")
    ).first()
    assert audit is not None
    detail = json.loads(audit.detail)
    assert detail == {"thumb": "https://img.plex/fallout.jpg"}
    assert "year" not in detail
    assert len(arr_honeytrap) == 0


async def test_audit_detail_neither_year_nor_thumb(linked_viewer, db, stub_discover, arr_honeytrap):
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Minimal Movie",
        "rating_key": "rk-min",
        "media_type": "movie",
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-min")
    ).first()
    assert audit is not None
    assert audit.detail is None
    assert len(arr_honeytrap) == 0


async def test_audit_detail_year_zero(linked_viewer, db, stub_discover, arr_honeytrap):
    """Year 0 is falsy in Python; verify it is not dropped."""
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Year Zero",
        "rating_key": "rk-zero",
        "media_type": "movie",
        "year": 0,
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-zero")
    ).first()
    assert audit is not None
    detail = json.loads(audit.detail)
    assert detail["year"] == 0
    assert len(arr_honeytrap) == 0


async def test_audit_detail_special_unicode_title(linked_viewer, db, stub_discover, arr_honeytrap):
    """Unicode, emojis, quotes in title do not corrupt RequestAudit."""
    ctx = ToolContext(user=linked_viewer, session=db)
    title = "Ο Άρχοντας των Δαχτυλιδιών: Η Επιστροφή του Βασιλιά (2003) 🍿🔥 '\""
    choice = {
        "title": title,
        "rating_key": "rk-lotr-greek",
        "media_type": "movie",
        "year": 2003,
    }
    res = await execute_request_media(ctx, choice)
    assert res["ok"] is True
    assert res["title"] == title

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-lotr-greek")
    ).first()
    assert audit is not None
    assert audit.title == title
    assert audit.backend == "pulsarr"
    assert len(arr_honeytrap) == 0


# ==============================================================================
# Challenge 3: Plex Upstream Failure & Error Resilience
# ==============================================================================

async def test_execute_request_media_upstream_plex_error(
    linked_viewer, db, monkeypatch, arr_honeytrap
):
    async def failing_add(rating_key, token):
        raise IntegrationError("plex_discover", "Plex Discover 503 Service Unavailable", 503)

    monkeypatch.setattr(plex_discover, "add_to_watchlist", failing_add)

    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "Failing Stream",
        "rating_key": "rk-fail",
        "media_type": "movie",
        "year": 2025,
    }

    res = await execute_request_media(ctx, choice)
    assert res["ok"] is False
    assert "Δεν μπόρεσα" in res["message"] or "Could not add" in res["message"]

    # Audit record must record result="error" and backend="pulsarr"
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-fail")
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "error"
    assert "Plex Discover 503 Service Unavailable" in audit.detail
    assert len(arr_honeytrap) == 0, "Arr must not be called even on Plex failure"


# ==============================================================================
# Challenge 4: Authentication & Validation Boundaries
# ==============================================================================

async def test_execute_request_media_unlinked_viewer(viewer, db, arr_honeytrap):
    # viewer has no plex_token_encrypted
    ctx = ToolContext(user=viewer, session=db)
    choice = {
        "title": "Unlinked Media",
        "rating_key": "rk-unlinked",
        "media_type": "movie",
    }

    res = await execute_request_media(ctx, choice)
    assert res["ok"] is False
    assert "συνδεδεμένος" in res["message"] or "linked" in res["message"]

    # No audit record written for unauthenticated call
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-unlinked")
    ).first()
    assert audit is None
    assert len(arr_honeytrap) == 0


async def test_execute_request_media_missing_rating_key(linked_viewer, db, arr_honeytrap):
    ctx = ToolContext(user=linked_viewer, session=db)
    choice = {
        "title": "No Key Media",
        "rating_key": "",
        "media_type": "movie",
    }

    res = await execute_request_media(ctx, choice)
    assert res["ok"] is False
    assert "έγκυρη" in res["message"] or "valid" in res["message"]

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.title == "No Key Media")
    ).first()
    assert audit is None
    assert len(arr_honeytrap) == 0


# ==============================================================================
# Challenge 5: Full Chat Confirmation Pipeline (execute_confirmation)
# ==============================================================================

async def test_execute_confirmation_series_selection(
    linked_viewer, db, stub_discover, arr_honeytrap
):
    """Full chat flow confirming a TV show from candidate list."""
    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=42)
    candidates = [
        {
            "title": "True Detective: Night Country",
            "year": 2024,
            "media_type": "series",
            "rating_key": "rk-td-4",
            "thumb": "https://img.plex/td4.jpg",
        },
        {
            "title": "True Detective Season 1",
            "year": 2014,
            "media_type": "series",
            "rating_key": "rk-td-1",
            "thumb": "https://img.plex/td1.jpg",
        },
    ]

    token = loop_module.pending.add(
        linked_viewer.id, 42, {"kind": "request_media", "candidates": candidates}
    )

    # User confirms the 2024 season/series
    result = await execute_confirmation(ctx, token, {"rating_key": "rk-td-4"})

    assert result["ok"] is True
    assert result["conversation_id"] == 42
    assert result["title"] == "True Detective: Night Country"
    assert len(arr_honeytrap) == 0, "No Arr calls during full execute_confirmation"

    # Confirm audit was written with backend="pulsarr"
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-td-4")
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "submitted"
    assert audit.media_type == "series"
    detail = json.loads(audit.detail)
    assert detail["year"] == 2024
    assert detail["thumb"] == "https://img.plex/td4.jpg"

    # Replay defense: token must now be consumed
    replay = await execute_confirmation(ctx, token, {"rating_key": "rk-td-4"})
    assert replay["ok"] is False
    assert replay["conversation_id"] is None


async def test_execute_confirmation_single_candidate_omitted_choice(
    linked_viewer, db, stub_discover, arr_honeytrap
):
    """When only 1 candidate exists, omitting rating_key in choice auto-selects it."""
    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=99)
    candidates = [
        {
            "title": "Oppenheimer",
            "year": 2023,
            "media_type": "movie",
            "rating_key": "rk-oppenheimer",
            "thumb": "https://img.plex/opp.jpg",
        }
    ]

    token = loop_module.pending.add(
        linked_viewer.id, 99, {"kind": "request_media", "candidates": candidates}
    )

    result = await execute_confirmation(ctx, token, None)
    assert result["ok"] is True
    assert result["title"] == "Oppenheimer"
    assert len(arr_honeytrap) == 0

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-oppenheimer")
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.media_type == "movie"


async def test_execute_confirmation_error_releases_token_for_retry(
    linked_viewer, db, monkeypatch, arr_honeytrap
):
    """If upstream Plex fails, the confirmation token must NOT be consumed."""
    call_count = 0

    async def flaky_add(rating_key, token):
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            raise IntegrationError("plex_discover", "Temporary network hiccup", 500)
        return True

    monkeypatch.setattr(plex_discover, "add_to_watchlist", flaky_add)

    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=77)
    candidates = [
        {
            "title": "Gladiator II",
            "year": 2024,
            "media_type": "movie",
            "rating_key": "rk-glad-2",
        }
    ]
    token = loop_module.pending.add(
        linked_viewer.id, 77, {"kind": "request_media", "candidates": candidates}
    )

    # First attempt fails due to upstream network
    first_res = await execute_confirmation(ctx, token, {"rating_key": "rk-glad-2"})
    assert first_res["ok"] is False

    # Second attempt succeeds using the SAME token (it was not destroyed)
    second_res = await execute_confirmation(ctx, token, {"rating_key": "rk-glad-2"})
    assert second_res["ok"] is True
    assert second_res["title"] == "Gladiator II"

    assert len(arr_honeytrap) == 0, "No Arr calls across retries"


# ==============================================================================
# Challenge 6: Locale (EL / EN) Message Content
# ==============================================================================

async def test_bilingual_response_messages(linked_viewer, db, stub_discover):
    # Greek viewer
    linked_viewer.locale = "el"
    db.add(linked_viewer)
    db.commit()
    ctx_el = ToolContext(user=linked_viewer, session=db)
    res_el = await execute_request_media(
        ctx_el, {"title": "Greek Movie", "rating_key": "rk-el", "media_type": "movie"}
    )
    assert res_el["ok"] is True
    assert "Το «Greek Movie» μπήκε στη watchlist σου στο Plex" in res_el["message"]

    # English viewer
    linked_viewer.locale = "en"
    db.add(linked_viewer)
    db.commit()
    ctx_en = ToolContext(user=linked_viewer, session=db)
    res_en = await execute_request_media(
        ctx_en, {"title": "English Movie", "rating_key": "rk-en", "media_type": "movie"}
    )
    assert res_en["ok"] is True
    assert "English Movie has been added to your Plex watchlist" in res_en["message"]


# ==============================================================================
# Challenge 7: HTTP Endpoint Integration (/api/chat/confirm)
# ==============================================================================

def test_chat_confirm_http_endpoint_movie_flow(as_viewer, linked_viewer, db, stub_discover, arr_honeytrap):
    """Calling POST /api/chat/confirm executes request_media with 0 Arr calls."""
    from app.models import Conversation

    conv = Conversation(user_id=linked_viewer.id, title="Test Chat")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    candidates = [
        {
            "title": "Challenger Inception",
            "year": 2010,
            "media_type": "movie",
            "rating_key": "rk-inception-http",
            "thumb": "https://img.plex/inc.jpg",
        }
    ]
    token = loop_module.pending.add(
        linked_viewer.id, conv.id, {"kind": "request_media", "candidates": candidates}
    )

    resp = as_viewer.post(
        "/api/chat/confirm",
        json={"token": token, "rating_key": "rk-inception-http"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["title"] == "Challenger Inception"

    # Zero calls to Arr
    assert len(arr_honeytrap) == 0

    # RequestAudit in DB
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-inception-http")
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "submitted"
    assert audit.media_type == "movie"
    detail = json.loads(audit.detail)
    assert detail["year"] == 2010


def test_chat_confirm_http_endpoint_show_flow(as_viewer, linked_viewer, db, stub_discover, arr_honeytrap):
    """Calling POST /api/chat/confirm for a TV show records media_type='show' and 0 Arr calls."""
    from app.models import Conversation

    conv = Conversation(user_id=linked_viewer.id, title="Test TV Chat")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    candidates = [
        {
            "title": "Challenger Breaking Bad",
            "year": 2008,
            "media_type": "show",
            "rating_key": "rk-bb-http",
            "thumb": "https://img.plex/bb.jpg",
        }
    ]
    token = loop_module.pending.add(
        linked_viewer.id, conv.id, {"kind": "request_media", "candidates": candidates}
    )

    resp = as_viewer.post(
        "/api/chat/confirm",
        json={"token": token, "rating_key": "rk-bb-http"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["title"] == "Challenger Breaking Bad"

    # Zero calls to Sonarr or Radarr
    assert len(arr_honeytrap) == 0

    # RequestAudit in DB
    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-bb-http")
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "submitted"
    assert audit.media_type == "show"
    detail = json.loads(audit.detail)
    assert detail["year"] == 2008


# ==============================================================================
# Challenge 8: Candidate Tamper Defense & Concurrency Race
# ==============================================================================

async def test_candidate_data_comes_strictly_from_server_store(
    linked_viewer, db, stub_discover, arr_honeytrap
):
    """Client cannot tamper with candidate properties (e.g. override year or title)."""
    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=88)
    server_candidates = [
        {
            "title": "Server Trusted Title",
            "year": 2020,
            "media_type": "movie",
            "rating_key": "rk-server-trusted",
            "thumb": "https://trusted/thumb.jpg",
        }
    ]
    token = loop_module.pending.add(
        linked_viewer.id, 88, {"kind": "request_media", "candidates": server_candidates}
    )

    # Attacker tries to inject spoofed fields in choice
    malicious_choice = {
        "rating_key": "rk-server-trusted",
        "title": "MALICIOUS INJECTED TITLE",
        "year": 1900,
        "media_type": "spoofed_type",
    }
    result = await execute_confirmation(ctx, token, malicious_choice)
    assert result["ok"] is True
    assert result["title"] == "Server Trusted Title"

    audit = db.exec(
        select(RequestAudit).where(RequestAudit.external_id == "rk-server-trusted")
    ).first()
    assert audit is not None
    assert audit.title == "Server Trusted Title"
    assert audit.media_type == "movie"
    detail = json.loads(audit.detail)
    assert detail["year"] == 2020
    assert len(arr_honeytrap) == 0


async def test_concurrent_confirmations_race_condition(
    linked_viewer, db, stub_discover, arr_honeytrap
):
    """When two confirmation requests arrive simultaneously for the same token,
    exactly one succeeds and the other fails safely without duplicate actions."""
    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=55)
    candidates = [
        {
            "title": "Race Test Movie",
            "year": 2021,
            "media_type": "movie",
            "rating_key": "rk-race-movie",
        }
    ]
    token = loop_module.pending.add(
        linked_viewer.id, 55, {"kind": "request_media", "candidates": candidates}
    )

    # Launch two concurrent attempts
    res1, res2 = await asyncio.gather(
        execute_confirmation(ctx, token, {"rating_key": "rk-race-movie"}),
        execute_confirmation(ctx, token, {"rating_key": "rk-race-movie"}),
    )

    # Exactly one must succeed and one must fail
    results = [res1["ok"], res2["ok"]]
    assert results.count(True) == 1
    assert results.count(False) == 1

    # Plex watchlist add called exactly ONCE
    add_calls = [c for c in stub_discover if c[0] == "add_to_watchlist"]
    assert len(add_calls) == 1

    # Zero Arr calls
    assert len(arr_honeytrap) == 0

