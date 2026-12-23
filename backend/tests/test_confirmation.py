import asyncio
import json
import sys

import pytest
from sqlmodel import select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app.agent import loop as loop_module
from app.agent.handlers import (
    ToolContext,
    execute_download_media,
    execute_request_media,
    prepare_download_media,
    prepare_request_media,
)
from app.agent.loop import execute_confirmation, pending
from app.agent.tools import ALL_TOOL_DECLARATIONS, TOOL_DECLARATIONS, VIEWER_WRITE_TOOLS, WRITE_TOOLS
from app.integrations.arr import radarr, sonarr
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.models import RequestAudit
from app.security import COOKIE_NAME, issue_session


@pytest.fixture(autouse=True)
def hermetic_pulsarr(monkeypatch):
    """Never contact live Pulsarr in confirmation tests."""
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for meth in ("list_users", "get_quota_status", "get_pending_held_count", "get_user_watchlist", "get_approval_requests"):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


def stub_arr_lookup(monkeypatch, client, *, in_library: bool = True):
    """Make the Radarr or Sonarr lookup return one candidate."""
    async def lookup(term):
        return [{"title": term, "year": None, "tmdbId": 1, "tvdbId": 1}]

    async def get_ext(_external_id):
        if not in_library:
            return None
        return {
            "id": 1,
            "title": "Stubbed Title",
            "tmdbId": 1,
            "tvdbId": 1,
            "monitored": True,
            "hasFile": False,
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
                {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
            ],
            "tags": [],
        }

    monkeypatch.setattr(client, "lookup", lookup)
    monkeypatch.setattr(client, "get_by_external_id", get_ext)


async def download_media(ctx, **kwargs):
    """Prepare, then confirm, the way the chat card does. Returns the outcome."""
    prepared = await prepare_download_media(ctx, **kwargs)
    if "confirmation" not in prepared:
        return prepared
    return await execute_download_media(ctx, prepared["confirmation"])

CANDIDATES = [
    {
        "title": "Dune: Part Two",
        "year": 2024,
        "media_type": "movie",
        "rating_key": "rk-2024",
        "guid": "plex://movie/abc",
        "summary": "",
        "thumb": None,
    },
    {
        "title": "Dune",
        "year": 1984,
        "media_type": "movie",
        "rating_key": "rk-1984",
        "guid": "plex://movie/def",
        "summary": "",
        "thumb": None,
    },
]


@pytest.fixture
def stub_discover(monkeypatch):
    calls: list[tuple] = []

    async def fake_search(query, token, *, media_type=None, limit=6):
        calls.append(("search", query, token))
        return CANDIDATES

    async def fake_add(rating_key, token):
        calls.append(("add", rating_key, token))
        return True

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)
    return calls


@pytest.fixture
def linked_viewer(viewer, db):
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("plex-token-123")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)
    return viewer


def test_write_tools_are_registered_as_write_tools():
    """A new write tool added without updating WRITE_TOOLS would bypass the gate."""
    declared = {tool["name"] for tool in ALL_TOOL_DECLARATIONS}
    viewer_declared = {tool["name"] for tool in TOOL_DECLARATIONS}
    assert WRITE_TOOLS <= declared
    assert VIEWER_WRITE_TOOLS <= viewer_declared
    assert VIEWER_WRITE_TOOLS == {
        "request_media",
        "download_media",
        "remove_from_watchlist",
        "rescue_leaving_soon",
        "contact_owner",
        "request_subtitles",
        "fix_subtitle_timing",
    }
    assert WRITE_TOOLS == VIEWER_WRITE_TOOLS | {
        "admin_review_pulsarr_approval",
        "admin_fix_stuck_download",
        "admin_reply_escalation",
        "admin_invite_plex_user",
        "admin_revert_subtitle_timing",
    }


async def test_preparing_a_request_has_no_side_effect(linked_viewer, db, stub_discover):
    ctx = ToolContext(user=linked_viewer, session=db)
    result = await prepare_request_media(ctx, title="Dune")

    assert "confirmation" in result
    assert len(result["confirmation"]["candidates"]) == 2
    # Searched, but nothing was written.
    assert [c[0] for c in stub_discover] == ["search"]


async def test_execution_requires_a_valid_token(linked_viewer, db, stub_discover):
    ctx = ToolContext(user=linked_viewer, session=db)
    result = await execute_confirmation(ctx, "not-a-real-token", None)
    assert result["ok"] is False
    assert [c[0] for c in stub_discover] == []


async def test_confirmation_executes_the_chosen_candidate(
    linked_viewer, db, stub_discover
):
    ctx = ToolContext(user=linked_viewer, session=db)
    await prepare_request_media(ctx, title="Dune")

    token = loop_module.pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": CANDIDATES}
    )
    result = await execute_confirmation(ctx, token, {"rating_key": "rk-1984"})

    assert result["ok"] is True
    adds = [c for c in stub_discover if c[0] == "add"]
    assert len(adds) == 1
    # The 1984 film, not the 2024 one that happened to be listed first.
    assert adds[0][1] == "rk-1984"


async def test_a_token_works_only_once(linked_viewer, db, stub_discover):
    ctx = ToolContext(user=linked_viewer, session=db)
    token = pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": CANDIDATES}
    )

    first = await execute_confirmation(ctx, token, {"rating_key": "rk-2024"})
    second = await execute_confirmation(ctx, token, {"rating_key": "rk-2024"})

    assert first["ok"] is True
    assert second["ok"] is False
    assert len([c for c in stub_discover if c[0] == "add"]) == 1


async def test_a_token_cannot_be_used_by_another_user(
    linked_viewer, owner, db, stub_discover
):
    """A leaked token must not let a different account act on it."""
    token = pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": CANDIDATES}
    )

    attacker_ctx = ToolContext(user=owner, session=db)
    result = await execute_confirmation(attacker_ctx, token, {"rating_key": "rk-2024"})

    assert result["ok"] is False
    assert [c for c in stub_discover if c[0] == "add"] == []


async def test_ambiguous_request_refuses_without_a_choice(
    linked_viewer, db, stub_discover
):
    ctx = ToolContext(user=linked_viewer, session=db)
    token = pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": CANDIDATES}
    )
    result = await execute_confirmation(ctx, token, None)

    assert result["ok"] is False
    assert [c for c in stub_discover if c[0] == "add"] == []


async def test_request_uses_the_callers_own_token(linked_viewer, db, stub_discover):
    """Watchlist writes must be made as the caller, never as anyone else."""
    ctx = ToolContext(user=linked_viewer, session=db)
    token = pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": [CANDIDATES[0]]}
    )
    await execute_confirmation(ctx, token, {"rating_key": "rk-2024"})

    add_call = next(c for c in stub_discover if c[0] == "add")
    assert add_call[2] == "plex-token-123"


async def test_unlinked_user_cannot_request(viewer, db, stub_discover):
    """No stored Plex token means no watchlist write is even attempted."""
    ctx = ToolContext(user=viewer, session=db)
    result = await prepare_request_media(ctx, title="Dune")

    assert "error" in result
    assert "confirmation" not in result
    assert stub_discover == []


def test_confirm_endpoint_requires_authentication(client):
    response = client.post("/api/chat/confirm", json={"token": "x"})
    assert response.status_code == 401


def test_confirm_endpoint_rejects_a_foreign_token(client, linked_viewer, owner):
    token = pending.add(
        linked_viewer.id, 1, {"kind": "request_media", "candidates": CANDIDATES}
    )
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))

    response = client.post(
        "/api/chat/confirm", json={"token": token, "rating_key": "rk-2024"}
    )
    assert response.status_code == 200
    assert response.json()["ok"] is False


def test_confirm_contact_owner_execution(client, linked_viewer):
    token = pending.add(
        linked_viewer.id, 1, {"kind": "contact_owner", "summary": "Subtitles missing"}
    )
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    response = client.post("/api/chat/confirm", json={"token": token})
    assert response.status_code == 200
    data = response.json()
    assert data["ok"] is True
    assert "Discord" not in data["message"]
    assert "Thanos" in data["message"]


def test_confirm_contact_owner_execution_with_discord_configured(
    client, linked_viewer, monkeypatch
):
    from app.integrations.discord import discord

    async def fake_send(**_kwargs):
        return "msg-ok"

    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")
    monkeypatch.setattr(discord, "send_escalation", fake_send)

    token = pending.add(
        linked_viewer.id, 1, {"kind": "contact_owner", "summary": "Subtitles missing"}
    )
    client.cookies.set(COOKIE_NAME, issue_session(linked_viewer.id))

    response = client.post("/api/chat/confirm", json={"token": token})
    assert response.status_code == 200
    data = response.json()
    assert data["ok"] is True
    assert "Discord" not in data["message"]
    assert "ενημερώθηκε" in data["message"]
    assert "Thanos" in data["message"]


# ---------------------------------------------------------------------------
# Failure handling: the token must survive an action that did not happen
# ---------------------------------------------------------------------------


async def test_a_failed_action_leaves_the_token_usable(
    linked_viewer, db, stub_discover, monkeypatch
):
    """A failed confirmation has to stay retryable.

    The token used to be retired before the handler ran, so any upstream
    failure left the user looking at a live Confirm button whose every retry
    answered "that confirmation has expired" — a guaranteed dead end.
    """
    from app.integrations.base import IntegrationError

    attempts: list[str] = []

    async def failing_add(rating_key, token):
        attempts.append(rating_key)
        raise IntegrationError("plex", "watchlist unreachable")

    monkeypatch.setattr(plex_discover, "add_to_watchlist", failing_add)

    ctx = ToolContext(user=linked_viewer, session=db)
    token = loop_module.pending.add(
        linked_viewer.id, 7, {"kind": "request_media", "candidates": CANDIDATES}
    )

    first = await execute_confirmation(ctx, token, {"rating_key": "rk-1984"})
    assert first["ok"] is False
    assert attempts == ["rk-1984"]

    # The retry actually reaches the handler again rather than being rejected.
    second = await execute_confirmation(ctx, token, {"rating_key": "rk-1984"})
    assert attempts == ["rk-1984", "rk-1984"]
    assert "expired" not in (second.get("message") or "").lower()


async def test_a_successful_action_still_retires_the_token(
    linked_viewer, db, stub_discover
):
    ctx = ToolContext(user=linked_viewer, session=db)
    token = loop_module.pending.add(
        linked_viewer.id, 7, {"kind": "request_media", "candidates": CANDIDATES}
    )

    assert (await execute_confirmation(ctx, token, {"rating_key": "rk-1984"}))["ok"]
    replay = await execute_confirmation(ctx, token, {"rating_key": "rk-1984"})
    assert replay["ok"] is False
    # Exactly one watchlist write, despite two confirmations.
    assert len([c for c in stub_discover if c[0] == "add"]) == 1


async def test_a_missing_choice_does_not_burn_the_token(linked_viewer, db, stub_discover):
    """Being asked to pick a title is not a spent confirmation."""
    ctx = ToolContext(user=linked_viewer, session=db)
    token = loop_module.pending.add(
        linked_viewer.id, 7, {"kind": "request_media", "candidates": CANDIDATES}
    )

    nudge = await execute_confirmation(ctx, token, None)
    assert nudge["ok"] is False
    assert [c[0] for c in stub_discover] == []

    # Picking one afterwards works.
    done = await execute_confirmation(ctx, token, {"rating_key": "rk-2024"})
    assert done["ok"] is True


async def test_outcome_is_routed_to_the_issuing_conversation(
    linked_viewer, db, stub_discover
):
    """The outcome belongs in the conversation the card was raised in.

    It used to be written to whichever conversation was most recently updated,
    so starting a new chat before confirming dropped the result into an
    unrelated thread.
    """
    ctx = ToolContext(user=linked_viewer, session=db)
    token = loop_module.pending.add(
        linked_viewer.id, 42, {"kind": "request_media", "candidates": CANDIDATES}
    )
    result = await execute_confirmation(ctx, token, {"rating_key": "rk-1984"})
    assert result["conversation_id"] == 42


async def test_execute_request_media_does_not_call_arr(
    linked_viewer, db, stub_discover, monkeypatch
):
    called_arr = []

    async def fake_radarr(*args, **kwargs):
        called_arr.append(("radarr", args, kwargs))
        return {"status": "success"}

    async def fake_sonarr(*args, **kwargs):
        called_arr.append(("sonarr", args, kwargs))
        return {"status": "success"}

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_radarr)
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_sonarr)

    ctx = ToolContext(user=linked_viewer, session=db, conversation_id=1)
    choice = {
        "title": "Dune",
        "rating_key": "rk-1984",
        "media_type": "movie",
        "year": 1984,
        "thumb": "https://image.tmdb.org/dune1984.jpg",
    }
    result = await execute_request_media(ctx, choice)
    assert result.get("ok") is True
    assert len(called_arr) == 0, "execute_request_media must not call radarr or sonarr"

    audit = db.exec(
        select(RequestAudit).where(
            RequestAudit.user_id == linked_viewer.id,
            RequestAudit.external_id == "rk-1984",
        )
    ).first()
    assert audit is not None
    assert audit.backend == "pulsarr"
    assert audit.result == "submitted"
    assert audit.title == "Dune"
    detail = json.loads(audit.detail)
    assert detail["year"] == 1984
    assert detail["thumb"] == "https://image.tmdb.org/dune1984.jpg"


def test_download_media_is_a_gated_write_tool():
    """download_media must pause for a click: a write, prepared then executed on confirm."""
    from app.agent.handlers import EXECUTE_HANDLERS, PREPARE_HANDLERS, READ_HANDLERS

    assert "download_media" in WRITE_TOOLS
    assert "download_media" not in READ_HANDLERS
    assert PREPARE_HANDLERS["download_media"] is prepare_download_media
    assert EXECUTE_HANDLERS["download_media"] is execute_download_media
    declared = {tool["name"] for tool in TOOL_DECLARATIONS}
    assert "download_media" in declared


async def test_download_media_handler_returns_f6_diagnostic_fields_movie(
    linked_viewer, db, monkeypatch
):
    # Case 1: Not in library -> refused with not_in_library=True and NO confirmation card
    stub_arr_lookup(monkeypatch, radarr, in_library=False)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    ctx = ToolContext(user=linked_viewer, session=db)

    refused = await download_media(ctx, title="Inception", media_type="movie", year=2010)
    assert refused["ok"] is False
    assert refused["not_in_library"] is True
    assert refused["created_new"] is False
    assert refused["already_present"] is False
    assert refused["search_fired"] is False
    assert refused["command_name"] is None
    assert refused["monitored"] is False

    # Case 2: Existing library movie (nudge / re-search)
    stub_arr_lookup(monkeypatch, radarr, in_library=True)

    async def fake_add_or_search_existing(*args, **kwargs):
        return {
            "ok": True,
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 101,
            "title": "Inception",
            "year": 2010,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "MoviesSearch"},
            "message": "Movie 'Inception' already exists in Radarr. Initiated search.",
        }

    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_or_search_existing)
    res_exist = await download_media(ctx, title="Inception", media_type="movie", year=2010)

    assert res_exist["ok"] is True
    assert res_exist["service"] == "radarr"
    assert res_exist["created_new"] is False
    assert res_exist["already_present"] is True
    assert res_exist["search_fired"] is True
    assert res_exist["command_name"] == "MoviesSearch"
    assert res_exist["monitored"] is True
    assert res_exist["error_diagnosis"] is None
    assert res_exist["already_existed"] is True
    assert res_exist["search_initiated"] is True
    assert res_exist["has_file"] is False


async def test_download_media_handler_returns_f6_diagnostic_fields_series(
    linked_viewer, db, monkeypatch
):
    stub_arr_lookup(monkeypatch, sonarr)

    # Case: Series Season Search
    async def fake_add_or_search_series(*args, **kwargs):
        return {
            "ok": True,
            "action": "searched_existing_season",
            "already_existed": True,
            "series_id": 202,
            "title": "Severance",
            "year": 2022,
            "season": 2,
            "episode": None,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "SeasonSearch"},
            "message": "Initiated search for season 2 of 'Severance' on Sonarr.",
        }

    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_or_search_series)

    ctx = ToolContext(user=linked_viewer, session=db)
    res = await download_media(ctx, title="Severance", media_type="show", season=2)

    assert res["ok"] is True
    assert res["service"] == "sonarr"
    assert res["created_new"] is False
    assert res["already_present"] is True
    assert res["search_fired"] is True
    assert res["command_name"] == "SeasonSearch"
    assert res["monitored"] is True
    assert res["season"] == 2
    assert res["error_diagnosis"] is None


async def test_download_media_handler_unconfigured_error(
    linked_viewer, db, monkeypatch
):

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    ctx = ToolContext(user=linked_viewer, session=db)
    res = await download_media(ctx, title="Gladiator", media_type="movie")

    assert res["ok"] is False
    assert res["service"] == "radarr"
    assert res["error_diagnosis"] == "Radarr is not configured on this server."
    assert res["created_new"] is False
    assert res["already_present"] is False
    assert res["search_fired"] is False




async def test_download_media_runs_once_and_only_on_confirm(linked_viewer, db, monkeypatch):
    """Preparing dispatches nothing. Confirming dispatches once, by the resolved TMDB id."""
    from app.agent.loop import pending
    from app.agent.loop import execute_confirmation

    dispatched = []

    async def fake_add_movie(*args, **kwargs):
        dispatched.append(kwargs)
        return {"ok": True, "action": "searched_existing", "already_existed": True,
                "movie_id": 9, "title": "Inception", "year": 2010, "has_file": False,
                "search_initiated": True, "command": {"name": "MoviesSearch"}}

    stub_arr_lookup(monkeypatch, radarr, in_library=True)
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)

    ctx = ToolContext(user=linked_viewer, session=db)
    prepared = await prepare_download_media(ctx, title="Inception", media_type="movie", year=2010)
    assert prepared["confirmation"]["kind"] == "download_media"
    assert prepared["confirmation"]["tmdb_id"] == 1
    assert dispatched == []

    token = pending.add(linked_viewer.id or 0, 0, prepared["confirmation"])
    result = await execute_confirmation(ctx, token, None)
    assert result["ok"] is True
    assert len(dispatched) == 1
    assert dispatched[0]["tmdb_id"] == 1

    # The token is spent: a second click must not search again.
    again = await execute_confirmation(ctx, token, None)
    assert again["ok"] is False
    assert again["retryable"] is False
    assert len(dispatched) == 1


@pytest.mark.parametrize(
    ("locale", "expired_substr", "admin_substr", "unavailable_substr"),
    [
        ("en", "expired", "Admin privileges", "no longer available"),
        ("el", "έληξε", "δικαιώματα διαχειριστή", "δεν είναι πλέον διαθέσιμη"),
    ],
)
async def test_execute_confirmation_marks_retryable_flag_by_failure_kind(
    linked_viewer,
    db,
    monkeypatch,
    locale,
    expired_substr,
    admin_substr,
    unavailable_substr,
):
    """Non-retryable confirmation errors return retryable=False; retryable ones return True."""
    linked_viewer.locale = locale
    db.add(linked_viewer)
    db.commit()
    ctx = ToolContext(user=linked_viewer, session=db)

    # 1. Expired / unknown token -> retryable=False
    expired = await execute_confirmation(ctx, "missing-token", None)
    assert expired["ok"] is False
    assert expired["retryable"] is False
    assert expired_substr in expired["message"]

    # 2. Unauthorized admin_* token -> retryable=False and consumed
    admin_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "admin_invite_plex_user", "email": "a@example.com"},
    )
    unauth = await execute_confirmation(ctx, admin_token, None)
    assert unauth["ok"] is False
    assert unauth["retryable"] is False
    assert admin_substr in unauth["message"]

    # 3. Unknown / unavailable handler -> retryable=False
    unknown_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "legacy_removed_action"},
    )
    unavail = await execute_confirmation(ctx, unknown_token, None)
    assert unavail["ok"] is False
    assert unavail["retryable"] is False
    assert unavailable_substr in unavail["message"]

    # 4. Missing candidate selection -> retryable=True and token stays live
    choice_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "request_media", "candidates": CANDIDATES},
    )
    no_choice = await execute_confirmation(ctx, choice_token, None)
    assert no_choice["ok"] is False
    assert no_choice["retryable"] is True

    # 5. Handler raises exception -> retryable=True and token stays live
    async def boom_handler(_ctx, _arg):
        raise RuntimeError("transient outage")

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "contact_owner", boom_handler)
    boom_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "contact_owner", "summary": "buffering"},
    )
    failed = await execute_confirmation(ctx, boom_token, None)
    assert failed["ok"] is False
    assert failed["retryable"] is True
    # Released token can still be claimed
    assert pending.claim(boom_token, linked_viewer.id or 0) is not None


def test_confirm_endpoint_closes_persisted_card_on_non_retryable_failure(
    as_viewer, viewer, db
):
    """POST /api/chat/confirm marks persisted confirmation cancelled when retryable=False."""
    from app.models import Conversation, Message, MessageRole

    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    conv = Conversation(user_id=viewer.id or 0, title="Admin action")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    token = pending.add(
        viewer.id or 0,
        conv.id or 0,
        {"kind": "admin_invite_plex_user", "email": "friend@example.com"},
    )
    msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Ready to invite.",
        confirmations_json=json.dumps(
            [
                {
                    "token": token,
                    "kind": "admin_invite_plex_user",
                    "payload": {"email": "friend@example.com"},
                    "state": "pending",
                }
            ]
        ),
    )
    db.add(msg)
    db.commit()

    resp = as_viewer.post("/api/chat/confirm", json={"token": token})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert body["retryable"] is False
    assert "Admin privileges" in body["message"]

    detail = as_viewer.get(f"/api/chat/conversations/{conv.id}")
    assert detail.status_code == 200
    persisted = detail.json()["messages"][0]["confirmations"][0]
    assert persisted["state"] == "cancelled"
    assert "Admin privileges" in (persisted.get("outcome") or "")


def test_confirm_contact_owner_persists_conversation_id_for_admin_api(
    client, viewer, owner, db
):
    """Confirming an AI-prepared contact_owner card persists Escalation.conversation_id."""
    from app.models import Conversation, Escalation

    conv = Conversation(user_id=viewer.id or 0, title="Audio issue")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    token = pending.add(
        viewer.id or 0,
        conv.id or 0,
        {"kind": "contact_owner", "summary": "Audio out of sync on 4K"},
    )
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    resp = client.post("/api/chat/confirm", json={"token": token})
    assert resp.status_code == 200
    assert resp.json()["ok"] is True

    db.expire_all()
    escalation = db.exec(
        select(Escalation).where(Escalation.user_id == viewer.id)
    ).first()
    assert escalation is not None
    assert escalation.conversation_id == conv.id

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    admin_resp = client.get("/api/admin/escalations")
    assert admin_resp.status_code == 200
    items = admin_resp.json()["escalations"]
    matched = next(item for item in items if item["id"] == escalation.id)
    assert matched["conversation_id"] == conv.id


def test_prepare_escalation_confirm_persists_conversation_id_for_admin_api(
    client, viewer, owner, db
):
    """Confirming a /api/chat/prepare-escalation card persists Escalation.conversation_id."""
    from app.models import Conversation, Escalation

    conv = Conversation(user_id=viewer.id or 0, title="Buffering issue")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    prep = client.post(
        "/api/chat/prepare-escalation",
        json={"conversation_id": conv.id, "summary": "Stream keeps buffering"},
    )
    assert prep.status_code == 200
    token = prep.json()["token"]

    confirm_resp = client.post("/api/chat/confirm", json={"token": token})
    assert confirm_resp.status_code == 200
    assert confirm_resp.json()["ok"] is True

    db.expire_all()
    escalation = db.exec(
        select(Escalation).where(Escalation.user_id == viewer.id)
    ).first()
    assert escalation is not None
    assert escalation.conversation_id == conv.id

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    admin_resp = client.get("/api/admin/escalations")
    assert admin_resp.status_code == 200
    items = admin_resp.json()["escalations"]
    matched = next(item for item in items if item["id"] == escalation.id)
    assert matched["conversation_id"] == conv.id


async def test_confirm_contact_owner_falls_back_to_none_for_deleted_or_unowned_conversation(
    viewer, owner, db
):
    """Missing or unowned conversations fall back to None and restore ctx.conversation_id."""
    from app.models import Conversation, Escalation

    # 1. Conversation deleted before confirmation executes
    deleted_conv = Conversation(user_id=viewer.id or 0, title="Will be deleted")
    db.add(deleted_conv)
    db.commit()
    db.refresh(deleted_conv)
    deleted_id = deleted_conv.id or 0

    tok_deleted = pending.add(
        viewer.id or 0,
        deleted_id,
        {"kind": "contact_owner", "summary": "Deleted thread escalation"},
    )
    db.delete(deleted_conv)
    db.commit()

    ctx = ToolContext(user=viewer, session=db, conversation_id=999)
    res_deleted = await execute_confirmation(ctx, tok_deleted, None)
    assert res_deleted["ok"] is True
    assert ctx.conversation_id == 999

    # 2. Conversation owned by another user
    other_conv = Conversation(user_id=owner.id or 0, title="Owner thread")
    db.add(other_conv)
    db.commit()
    db.refresh(other_conv)

    tok_unowned = pending.add(
        viewer.id or 0,
        other_conv.id or 0,
        {"kind": "contact_owner", "summary": "Unowned thread escalation"},
    )
    res_unowned = await execute_confirmation(ctx, tok_unowned, None)
    assert res_unowned["ok"] is True
    assert ctx.conversation_id == 999

    db.expire_all()
    escalations = db.exec(
        select(Escalation)
        .where(Escalation.user_id == viewer.id)
        .order_by(Escalation.id.asc())
    ).all()
    assert len(escalations) == 2
    assert escalations[0].summary == "Deleted thread escalation"
    assert escalations[0].conversation_id is None
    assert escalations[1].summary == "Unowned thread escalation"
    assert escalations[1].conversation_id is None


async def test_execute_confirmation_early_terminal_failures_include_confirmation_kind(
    linked_viewer, db
):
    """Early retryable=False returns include _confirmation_kind when kind is a non-empty string."""
    ctx = ToolContext(user=linked_viewer, session=db)

    admin_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "admin_invite_plex_user", "email": "a@example.com"},
    )
    unauth = await execute_confirmation(ctx, admin_token, None)
    assert unauth["ok"] is False
    assert unauth["retryable"] is False
    assert unauth["_confirmation_kind"] == "admin_invite_plex_user"

    unknown_token = pending.add(
        linked_viewer.id or 0,
        0,
        {"kind": "legacy_removed_action"},
    )
    unavail = await execute_confirmation(ctx, unknown_token, None)
    assert unavail["ok"] is False
    assert unavail["retryable"] is False
    assert unavail["_confirmation_kind"] == "legacy_removed_action"

    empty_kind_token = pending.add(linked_viewer.id or 0, 0, {"kind": ""})
    empty_res = await execute_confirmation(ctx, empty_kind_token, None)
    assert empty_res["ok"] is False
    assert empty_res["retryable"] is False
    assert "_confirmation_kind" not in empty_res


def test_pending_claim_with_status_distinguishes_in_progress_and_preserves_user_binding():
    """claim_with_status reports in_progress for the owning user and expired for other users."""
    token = pending.add(user_id=101, conversation_id=55, payload={"kind": "request_subtitles"})

    # Different user cannot claim or discover an in-progress token
    assert pending.claim_with_status(token, user_id=202) == ("expired", None)

    # First claim by owner succeeds
    status, entry = pending.claim_with_status(token, user_id=101)
    assert status == "claimed"
    assert entry is not None

    # Duplicate claim while running reports in_progress for owner, still expired for others
    dup_status, dup_entry = pending.claim_with_status(token, user_id=101)
    assert dup_status == "in_progress"
    assert dup_entry is entry
    assert pending.claim(token, user_id=101) is None
    assert pending.claim_with_status(token, user_id=202) == ("expired", None)

    # Release allows re-claiming; consume expires it
    pending.release(token)
    re_status, re_entry = pending.claim_with_status(token, user_id=101)
    assert re_status == "claimed"
    assert re_entry is entry

    pending.consume(token)
    assert pending.claim_with_status(token, user_id=101) == ("expired", None)


@pytest.mark.parametrize(
    ("locale", "expected_substr"),
    [
        ("en", "already in progress"),
        ("el", "εκτελείται ήδη"),
    ],
)
async def test_duplicate_execute_confirmation_while_running_reports_in_progress(
    linked_viewer, db, monkeypatch, locale, expected_substr
):
    """A duplicate execute_confirmation call while the first is in flight returns in_progress without double-executing."""
    linked_viewer.locale = locale
    db.add(linked_viewer)
    db.commit()

    started = asyncio.Event()
    release_handler = asyncio.Event()
    call_count = 0

    async def slow_handler(_ctx, _arg):
        nonlocal call_count
        call_count += 1
        started.set()
        await release_handler.wait()
        return {"ok": True, "message": "Done"}

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "request_subtitles", slow_handler)

    token = pending.add(
        linked_viewer.id or 0,
        conversation_id=42,
        payload={"kind": "request_subtitles", "title": "Andor"},
    )
    ctx = ToolContext(user=linked_viewer, session=db)

    first_task = asyncio.create_task(execute_confirmation(ctx, token, None))
    await started.wait()

    # Second call while first is still running
    dup = await execute_confirmation(ctx, token, None)
    assert dup["ok"] is False
    assert dup["in_progress"] is True
    assert dup["retryable"] is True
    assert dup["conversation_id"] is None
    assert expected_substr in dup["message"]

    # Finish first call and verify handler ran exactly once
    release_handler.set()
    first = await first_task
    assert first["ok"] is True
    assert first["message"] == "Done"
    assert call_count == 1


def test_confirm_endpoint_duplicate_while_running_returns_in_progress_without_closing_card(
    as_viewer, viewer, db
):
    """POST /api/chat/confirm returns in_progress=True and leaves persisted card intact when token is running."""
    from app.models import Conversation, Message, MessageRole

    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    conv = Conversation(user_id=viewer.id or 0, title="Slow subtitles")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    token = pending.add(
        viewer.id or 0,
        conv.id or 0,
        {"kind": "request_subtitles", "title": "Andor"},
    )
    # Simulate an already in-flight execution holding the claim
    assert pending.claim(token, viewer.id or 0) is not None

    msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Ready to request subtitles.",
        confirmations_json=json.dumps(
            [{"token": token, "kind": "request_subtitles", "payload": {}, "state": "pending"}]
        ),
    )
    db.add(msg)
    db.commit()

    try:
        res = as_viewer.post("/api/chat/confirm", json={"token": token})
        assert res.status_code == 200
        body = res.json()
        assert body["ok"] is False
        assert body["in_progress"] is True
        assert body["retryable"] is True
        assert "already in progress" in body["message"]

        # Persisted card must NOT be marked cancelled, and no duplicate assistant message added
        db.expire_all()
        msgs = db.exec(
            select(Message).where(Message.conversation_id == conv.id)
        ).all()
        assert len(msgs) == 1
        persisted = json.loads(msgs[0].confirmations_json or "[]")
        assert persisted[0]["state"] == "pending"
    finally:
        pending.consume(token)


def test_pending_confirmations_status_tracks_idle_running_and_expired(monkeypatch):
    """PendingConfirmations.status() reports idle, running, and expired without claiming."""
    store = loop_module.PendingConfirmations()
    now = [1000.0]
    monkeypatch.setattr(loop_module.time, "monotonic", lambda: now[0])

    token = store.add(user_id=7, conversation_id=10, payload={"kind": "request_subtitles"})
    assert store.status(token, 7) == "idle"
    # Different user cannot inspect another user's token
    assert store.status(token, 999) == "expired"

    # Claiming marks it running
    assert store.claim(token, 7) is not None
    assert store.status(token, 7) == "running"

    # Running tokens are not pruned even past CONFIRMATION_TTL
    now[0] += loop_module.CONFIRMATION_TTL + 5
    assert store.status(token, 7) == "running"

    # Releasing after a retryable failure returns it to idle (until TTL prune)
    now[0] = 1000.0 + 10.0
    store.release(token)
    assert store.status(token, 7) == "idle"

    # Once past CONFIRMATION_TTL while idle, status prunes and returns expired
    now[0] = 1000.0 + loop_module.CONFIRMATION_TTL + 1
    assert store.status(token, 7) == "expired"

    # Consumed or missing tokens also report expired
    token2 = store.add(user_id=7, conversation_id=10, payload={"kind": "request_subtitles"})
    assert store.status(token2, 7) == "idle"
    store.consume(token2)
    assert store.status(token2, 7) == "expired"
    assert store.status("nonexistent-token", 7) == "expired"


def test_conversation_detail_exposes_live_status_for_pending_confirmations(
    as_viewer, viewer, db
):
    """GET /api/chat/conversations/{id} enriches pending confirmations with live_status."""
    from app.models import Conversation, Message, MessageRole

    conv = Conversation(user_id=viewer.id or 0, title="Live status check")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    token_live = pending.add(
        viewer.id or 0,
        conv.id or 0,
        {"kind": "request_subtitles", "title": "Andor"},
    )
    token_missing = "expired-or-restarted-token"

    msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Confirm below.",
        confirmations_json=json.dumps(
            [
                {"token": token_live, "kind": "request_subtitles", "payload": {}, "state": "pending"},
                {"token": token_missing, "kind": "request_subtitles", "payload": {}, "state": "pending"},
                {
                    "token": "already-done",
                    "kind": "request_subtitles",
                    "payload": {},
                    "state": "resolved",
                    "outcome": "Done",
                },
            ]
        ),
    )
    db.add(msg)
    db.commit()

    try:
        # 1. Idle (unexecuted) + expired + resolved
        res = as_viewer.get(f"/api/chat/conversations/{conv.id}")
        assert res.status_code == 200
        confs = res.json()["messages"][0]["confirmations"]
        assert confs[0]["live_status"] == "idle"
        assert confs[1]["live_status"] == "expired"
        assert "live_status" not in confs[2]

        # 2. Claimed -> running
        assert pending.claim(token_live, viewer.id or 0) is not None
        res_running = as_viewer.get(f"/api/chat/conversations/{conv.id}")
        assert res_running.status_code == 200
        assert res_running.json()["messages"][0]["confirmations"][0]["live_status"] == "running"

        # 3. Released after retryable error -> idle again
        pending.release(token_live)
        res_released = as_viewer.get(f"/api/chat/conversations/{conv.id}")
        assert res_released.status_code == 200
        assert res_released.json()["messages"][0]["confirmations"][0]["live_status"] == "idle"

        # 4. Removed / expired -> expired
        pending.consume(token_live)
        res_expired = as_viewer.get(f"/api/chat/conversations/{conv.id}")
        assert res_expired.status_code == 200
        assert res_expired.json()["messages"][0]["confirmations"][0]["live_status"] == "expired"
    finally:
        pending.consume(token_live)


@pytest.mark.parametrize(
    "failure_mode",
    [
        "missing_selection",
        "service_maintenance",
        "circuit_breaker_open",
        "unexpected_exception",
        "retryable_dict_explicit",
        "retryable_dict_implicit",
    ],
)
def test_confirm_endpoint_retryable_failures_do_not_persist_messages(
    as_viewer, viewer, db, monkeypatch, failure_mode
):
    """Retryable confirmation failures must not persist messages, mutate card state, or leak internal keys."""
    from datetime import UTC, datetime

    from app.integrations.base import CircuitBreakerOpenError, ServiceMaintenanceError
    from app.models import Conversation, Message, MessageRole
    from app.routers import chat as chat_router

    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    conv = Conversation(
        user_id=viewer.id or 0,
        title=f"Retryable confirm ({failure_mode})",
        updated_at=datetime(2025, 1, 1, 0, 0, 0, tzinfo=UTC),
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    original_updated_at = conv.updated_at

    if failure_mode == "missing_selection":
        kind = "request_media"
        payload = {"kind": kind, "candidates": CANDIDATES}
        retry_body_fail = {}
        retry_body_ok = {"rating_key": CANDIDATES[0]["rating_key"]}
    else:
        kind = "request_subtitles"
        payload = {"kind": kind, "title": "Andor"}
        retry_body_fail = {}
        retry_body_ok = {}

    fail_remaining = 2
    handler_calls = 0

    async def fake_handler(_ctx, _arg):
        nonlocal fail_remaining, handler_calls
        handler_calls += 1
        if failure_mode != "missing_selection" and fail_remaining > 0:
            fail_remaining -= 1
            if failure_mode == "service_maintenance":
                raise ServiceMaintenanceError("bazarr")
            if failure_mode == "circuit_breaker_open":
                raise CircuitBreakerOpenError("bazarr", retry_after=30)
            if failure_mode == "unexpected_exception":
                raise RuntimeError("transient boom")
            if failure_mode == "retryable_dict_explicit":
                return {
                    "ok": False,
                    "retryable": True,
                    "message": "Temporary hiccup, try again.",
                }
            if failure_mode == "retryable_dict_implicit":
                return {
                    "ok": False,
                    "message": "Temporary hiccup without retryable flag.",
                }
        return {"ok": True, "message": "Confirmed successfully."}

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, kind, fake_handler)

    real_open_session = chat_router.open_session
    open_session_calls = 0

    def counting_open_session():
        nonlocal open_session_calls
        open_session_calls += 1
        return real_open_session()

    monkeypatch.setattr(chat_router, "open_session", counting_open_session)

    token = pending.add(viewer.id or 0, conv.id or 0, payload)
    msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Please confirm below.",
        confirmations_json=json.dumps(
            [{"token": token, "kind": kind, "payload": payload, "state": "pending"}]
        ),
    )
    db.add(msg)
    db.commit()

    try:
        # Two consecutive retryable failures must not touch the DB or leak internal keys
        for _ in range(2):
            res = as_viewer.post(
                "/api/chat/confirm",
                json={"token": token, **retry_body_fail},
            )
            assert res.status_code == 200
            body = res.json()
            assert body["ok"] is False
            assert body["retryable"] is True
            assert body.get("message")
            assert "conversation_id" not in body
            assert "_confirmation_kind" not in body

            assert open_session_calls == 0

            db.expire_all()
            msgs = db.exec(
                select(Message)
                .where(Message.conversation_id == conv.id)
                .order_by(Message.id)
            ).all()
            assert len(msgs) == 1
            persisted = json.loads(msgs[0].confirmations_json or "[]")
            assert persisted[0]["state"] == "pending"

            refreshed_conv = db.get(Conversation, conv.id)
            assert refreshed_conv is not None
            assert refreshed_conv.pending_deltas_json is None
            assert refreshed_conv.updated_at == original_updated_at

        # A subsequent successful retry resolves the card and persists exactly one outcome message
        res_ok = as_viewer.post(
            "/api/chat/confirm",
            json={"token": token, **retry_body_ok},
        )
        assert res_ok.status_code == 200
        ok_body = res_ok.json()
        assert ok_body["ok"] is True
        assert ok_body["message"] == "Confirmed successfully."
        assert "conversation_id" not in ok_body
        assert "_confirmation_kind" not in ok_body

        assert open_session_calls == 1

        db.expire_all()
        msgs = db.exec(
            select(Message)
            .where(Message.conversation_id == conv.id)
            .order_by(Message.id)
        ).all()
        assert len(msgs) == 2
        assert msgs[1].role == MessageRole.ASSISTANT
        assert msgs[1].content == "Confirmed successfully."
        persisted = json.loads(msgs[0].confirmations_json or "[]")
        assert persisted[0]["state"] == "resolved"
        assert persisted[0]["outcome"] == "Confirmed successfully."

        refreshed_conv = db.get(Conversation, conv.id)
        assert refreshed_conv is not None
        deltas = json.loads(refreshed_conv.pending_deltas_json or "[]")
        assert len(deltas) == 1
        assert deltas[0]["status"] == "confirmed"
        assert refreshed_conv.updated_at != original_updated_at
    finally:
        pending.consume(token)





