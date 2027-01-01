"""End-to-end chat turns with a mocked model.

Exercises the whole path: HTTP -> orchestration loop -> tool dispatch ->
follow-up model call -> SSE frames on the wire.
"""

import json

import httpx
import pytest
import respx

from app.integrations.tautulli import tautulli

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"

ACTIVITY = {
    "stream_count": "2",
    "total_bandwidth": 25000,
    "sessions": [
        {
            "session_key": "1",
            "user_id": "1001",
            "friendly_name": "nikos",
            "media_type": "movie",
            "full_title": "Dune: Part Two",
            "state": "buffering",
            "transcode_decision": "transcode",
            "video_decision": "transcode",
            "video_full_resolution": "4k",
            "stream_video_full_resolution": "1080p",
            "player": "Chrome",
            "bandwidth": 12000,
        },
        {
            "session_key": "2",
            "user_id": "2002",
            "friendly_name": "maria",
            "media_type": "movie",
            "full_title": "Heat",
            "state": "playing",
            "transcode_decision": "direct play",
            "player": "Apple TV",
        },
    ],
}


def sse(*frames: str) -> bytes:
    return ("".join(f"data: {frame}\n\n" for frame in frames)).encode()


def parse_sse(body: str) -> list[dict]:
    events = []
    for block in body.split("\n\n"):
        payload = "\n".join(
            line[5:].lstrip() for line in block.split("\n") if line.startswith("data:")
        )
        if payload.strip():
            events.append(json.loads(payload))
    return events


@pytest.fixture(autouse=True)
def stub_tautulli(monkeypatch):
    from app.integrations.pulsarr import pulsarr

    async def fake_activity():
        return ACTIVITY

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    for meth in ("list_users", "get_quota_status", "get_pending_held_count", "get_user_watchlist", "get_approval_requests"):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


@pytest.fixture(autouse=True)
def gemini_key(monkeypatch):
    from app.agent.gemini import breaker, gemini

    monkeypatch.setattr(gemini, "api_key", "test-key")
    breaker.record_success()  # start each test with a closed breaker


@respx.mock
def test_full_turn_calls_a_tool_then_answers(as_viewer):
    """The model asks for playback data, we run it, and it answers from the result."""
    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_1","name":"get_my_playback","arguments":{}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":'
                    '{"text":"Κολλάει επειδή γίνεται transcode."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "γιατί κολλάει;"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    kinds = [e["type"] for e in events]

    assert "tool" in kinds
    assert "text" in kinds
    assert kinds[-1] == "done"

    tool_events = [e for e in events if e["type"] == "tool"]
    assert tool_events[0]["name"] == "get_my_playback"
    assert {e["status"] for e in tool_events} == {"running", "done"}

    text = "".join(e["text"] for e in events if e["type"] == "text")
    assert "transcode" in text


@respx.mock
def test_tool_result_sent_back_carries_only_the_callers_session(as_viewer):
    """The follow-up request must not contain another user's data."""
    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.completed","interaction":{"id":"int_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_1","name":"get_my_playback","arguments":{}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"ok"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    as_viewer.post("/api/chat/stream", json={"message": "γιατί κολλάει;"})

    follow_up = json.loads(respx.calls[1].request.content)
    payload = json.dumps(follow_up)

    assert "Dune: Part Two" in payload  # the caller's own stream
    assert "maria" not in payload.lower()  # someone else's
    assert "Heat" not in payload

    # And the turn is chained to the interaction that requested the tool.
    assert follow_up["previous_interaction_id"] == "int_1"
    assert follow_up["input"][0]["type"] == "function_result"
    assert follow_up["input"][0]["call_id"] == "call_1"


@respx.mock
def test_write_tool_emits_a_confirmation_and_does_not_execute(as_viewer, viewer, db):
    """A request_media call must surface a card, not add anything."""
    from app.integrations.plex_discover import plex_discover
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("token-abc")
    db.add(viewer)
    db.commit()

    added: list[str] = []

    async def fake_search(query, token, *, media_type=None, limit=6):
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-1",
                "guid": "plex://movie/x",
                "summary": "",
                "thumb": None,
            }
        ]

    async def fake_add(rating_key, token):
        added.append(rating_key)
        return True

    plex_discover.search = fake_search  # type: ignore[method-assign]
    plex_discover.add_to_watchlist = fake_add  # type: ignore[method-assign]

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.completed","interaction":{"id":"int_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"c1","name":"request_media","arguments":'
                    '{"title":"Dune Part Two"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":'
                    '{"text":"Επιβεβαίωσε παρακάτω."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "φέρε το Dune"})
    events = parse_sse(response.text)

    confirmations = [e for e in events if e["type"] == "confirmation"]
    assert len(confirmations) == 1
    assert confirmations[0]["kind"] == "request_media"
    assert confirmations[0]["payload"]["candidates"][0]["title"] == "Dune: Part Two"

    # Nothing was written — that needs the confirm endpoint.
    assert added == []

    # Now confirm, and it goes through.
    confirm = as_viewer.post(
        "/api/chat/confirm",
        json={"token": confirmations[0]["token"], "rating_key": "rk-1"},
    )
    assert confirm.status_code == 200
    assert confirm.json()["ok"] is True
    assert added == ["rk-1"]


@respx.mock
def test_model_error_becomes_a_graceful_event(as_viewer, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    respx.post(ENDPOINT).mock(return_value=httpx.Response(429, json={"error": "quota"}))

    response = as_viewer.post("/api/chat/stream", json={"message": "hi"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    assert events[-1]["type"] == "error"
    assert events[-1]["code"].startswith("assistant_rate_limited:")


def test_rate_limited_user_gets_429(as_viewer, viewer, db, monkeypatch):
    from app.agent.loop import record_usage
    from app.config import settings

    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 2)
    for _ in range(2):
        record_usage(db, viewer)

    response = as_viewer.post("/api/chat/stream", json={"message": "hi"})
    assert response.status_code == 429
    assert response.json()["detail"]["code"] == "rate_limited"


def test_conversation_history_is_scoped_to_its_owner(as_viewer, owner, db, client):
    from app.models import Conversation
    from app.security import COOKIE_NAME, issue_session

    conversation = Conversation(user_id=owner.id or 0, title="owner's chat")
    db.add(conversation)
    db.commit()
    db.refresh(conversation)

    # The viewer must not be able to read the owner's conversation.
    response = as_viewer.get(f"/api/chat/conversations/{conversation.id}")
    assert response.status_code == 404

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    assert client.get(f"/api/chat/conversations/{conversation.id}").status_code == 200


def test_timestamps_are_serialised_as_utc(as_viewer, viewer, db):
    from app.models import Conversation

    db.add(Conversation(user_id=viewer.id or 0, title="t"))
    db.commit()

    body = as_viewer.get("/api/chat/conversations").json()
    updated = body["conversations"][0]["updated_at"]
    # Without an offset the browser would read this as local time.
    assert updated.endswith("+00:00")


@respx.mock
def test_chat_flow_get_download_status(as_viewer, monkeypatch):
    """End-to-end test: user asks about downloads, model calls get_download_status, and streams response."""
    from app.config import settings
    from app.integrations.qbittorrent import qbittorrent

    qb_url = "http://qbittorrent-chat-test:8080"
    monkeypatch.setattr(settings, "qbittorrent_url", qb_url)
    monkeypatch.setattr(settings, "qbittorrent_username", "admin")
    monkeypatch.setattr(settings, "qbittorrent_password", "pass")
    monkeypatch.setattr(qbittorrent, "base_url", qb_url)
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")
    monkeypatch.setattr(qbittorrent, "_sid", "test-sid")
    qbittorrent.get_transfer_info.cache_clear()
    qbittorrent.get_torrents.cache_clear()

    respx.get(f"{qb_url}/api/v2/transfer/info").respond(
        status_code=200,
        json={"connection_status": "connected", "dl_info_speed": 15728640, "up_info_speed": 0},
    )
    respx.get(f"{qb_url}/api/v2/torrents/info").respond(
        status_code=200,
        json=[
            {
                "hash": "dune-hash",
                "name": "Dune.Part.Two.2024.2160p",
                "progress": 0.734,
                "dlspeed": 15728640,
                "upspeed": 0,
                "eta": 450,
                "state": "downloading",
                "size": 50000000000,
                "completed": 36700000000,
                "num_seeds": 50,
                "num_leechs": 10,
            }
        ],
    )

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_dl_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_dl_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_dl_1","name":"get_download_status","arguments":{"query":"Dune"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":'
                    '{"text":"Το Dune Part Two κατεβαίνει στο 73.4% με ταχύτητα 15.0 MB/s και απομένουν περίπου 7 λεπτά."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_dl_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Πώς πάει το Dune;"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    kinds = [e["type"] for e in events]

    assert "tool" in kinds
    assert "text" in kinds
    assert kinds[-1] == "done"

    tool_events = [e for e in events if e["type"] == "tool"]
    assert tool_events[0]["name"] == "get_download_status"
    assert {e["status"] for e in tool_events} == {"running", "done"}

    text = "".join(e["text"] for e in events if e["type"] == "text")
    assert "73.4%" in text
    assert "15.0 MB/s" in text


def test_prepare_escalation_endpoint(as_viewer):
    response = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Buffering on TV"},
    )
    assert response.status_code == 200
    data = response.json()
    assert "token" in data
    assert data["kind"] == "contact_owner"
    assert data["payload"]["summary"] == "Buffering on TV"
    assert "session_count" in data["payload"]


def test_prepare_escalation_persists_message_and_sets_title(as_viewer, db):
    from sqlmodel import select
    from app.models import Conversation, Message, MessageRole

    response = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Buffering on Apple TV during 4K playback"},
    )
    assert response.status_code == 200
    data = response.json()
    conv_id = data["conversation_id"]
    token = data["token"]

    # Persisted Message row in SQLite has confirmations_json with pending state.
    msgs = db.exec(select(Message).where(Message.conversation_id == conv_id)).all()
    assert len(msgs) == 1
    assert msgs[0].role == MessageRole.ASSISTANT
    assert msgs[0].confirmations_json is not None
    stored_confirmations = json.loads(msgs[0].confirmations_json)
    assert len(stored_confirmations) == 1
    assert stored_confirmations[0]["token"] == token
    assert stored_confirmations[0]["kind"] == "contact_owner"
    assert stored_confirmations[0]["state"] == "pending"
    assert stored_confirmations[0]["payload"]["summary"] == "Buffering on Apple TV during 4K playback"

    conv = db.get(Conversation, conv_id)
    assert conv is not None
    assert conv.title != "New conversation"
    assert conv.title == "Buffering on Apple TV during 4K playback"

    # Reloading conversation via GET returns the confirmation card and title.
    detail = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    assert detail.status_code == 200
    detail_data = detail.json()
    assert detail_data["title"] == "Buffering on Apple TV during 4K playback"
    assert len(detail_data["messages"]) == 1
    card = detail_data["messages"][0]["confirmations"][0]
    assert card["token"] == token
    assert card["kind"] == "contact_owner"
    assert card["state"] == "pending"
    assert card["payload"]["summary"] == "Buffering on Apple TV during 4K playback"


def test_prepare_escalation_confirm_and_cancel_sync_persisted_state(as_viewer):
    # Confirm flow -> persisted state becomes "resolved".
    prep_confirm = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Audio out of sync on Dune"},
    )
    assert prep_confirm.status_code == 200
    confirm_data = prep_confirm.json()

    confirmed = as_viewer.post(
        "/api/chat/confirm",
        json={"token": confirm_data["token"]},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["ok"] is True

    reloaded_confirmed = as_viewer.get(
        f"/api/chat/conversations/{confirm_data['conversation_id']}"
    ).json()
    card_confirmed = reloaded_confirmed["messages"][0]["confirmations"][0]
    assert card_confirmed["token"] == confirm_data["token"]
    assert card_confirmed["state"] == "resolved"
    assert card_confirmed.get("outcome")

    # Cancel flow -> persisted state becomes "cancelled".
    prep_cancel = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Subtitles missing on Heat"},
    )
    assert prep_cancel.status_code == 200
    cancel_data = prep_cancel.json()

    cancelled = as_viewer.post(
        "/api/chat/confirm/cancel",
        json={"token": cancel_data["token"]},
    )
    assert cancelled.status_code == 200
    assert cancelled.json()["ok"] is True

    reloaded_cancelled = as_viewer.get(
        f"/api/chat/conversations/{cancel_data['conversation_id']}"
    ).json()
    card_cancelled = reloaded_cancelled["messages"][0]["confirmations"][0]
    assert card_cancelled["token"] == cancel_data["token"]
    assert card_cancelled["state"] == "cancelled"
    assert card_cancelled.get("outcome")


@pytest.mark.parametrize(
    "prompt",
    [
        "Notify Thanos about a playback issue with Dune: Part Two.",
        "Ειδοποίησε τον Thanos για πρόβλημα αναπαραγωγής στο «Dune: Part Two».",
        "Notify Thanos about a playback quality issue.",
        "Ειδοποίησε τον Thanos για πρόβλημα ποιότητας/αναπαραγωγής.",
    ],
)
def test_prepare_escalation_preserves_structured_playback_prompts(as_viewer, prompt):
    response = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": prompt},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["payload"]["summary"] == prompt

    detail = as_viewer.get(f"/api/chat/conversations/{data['conversation_id']}").json()
    assert detail["title"] == prompt[:60]
    assert detail["messages"][0]["confirmations"][0]["payload"]["summary"] == prompt


def test_prepare_escalation_generic_phrases_use_owner_display_name(
    as_viewer, viewer, db, monkeypatch
):
    from app.config import settings
    from app.models import Conversation, Message, MessageRole

    monkeypatch.setattr(settings, "owner_display_name", "Κώστας")

    # Empty thread + generic Greek prompt (with accusative inflection and without diacritics) -> localized EL fallback.
    for generic_el in (
        "Ειδοποίησε τον Κώστα για αυτό το πρόβλημα.",
        "ειδοποιησε τον κωστα",
        "Ειδοποίησε τον Κώστας",
    ):
        resp = as_viewer.post("/api/chat/prepare-escalation", json={"summary": generic_el})
        assert resp.status_code == 200
        assert resp.json()["payload"]["summary"] == "Αίτημα υποστήριξης από τον χρήστη"

    # Switch viewer to EN and test custom ASCII owner name.
    viewer.locale = "en"
    db.add(viewer)
    db.commit()
    monkeypatch.setattr(settings, "owner_display_name", "Alice")

    resp_en = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Notify Alice about this issue."},
    )
    assert resp_en.status_code == 200
    assert resp_en.json()["payload"]["summary"] == "User requested assistance"

    # Structured prompt with custom owner name is preserved.
    structured = "Notify Alice about a playback issue with Interstellar."
    resp_structured = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": structured},
    )
    assert resp_structured.status_code == 200
    assert resp_structured.json()["payload"]["summary"] == structured

    # Generic prompt inside an existing thread uses the latest user message and keeps existing title.
    conv = Conversation(user_id=viewer.id or 0, title="Existing thread title")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(
        Message(
            conversation_id=conv.id or 0,
            role=MessageRole.USER,
            content="My 4K stream keeps pausing every 10 seconds",
        )
    )
    db.commit()

    resp_thread = as_viewer.post(
        "/api/chat/prepare-escalation",
        json={"summary": "Notify Alice", "conversation_id": conv.id},
    )
    assert resp_thread.status_code == 200
    assert resp_thread.json()["payload"]["summary"] == "My 4K stream keeps pausing every 10 seconds"

    detail = as_viewer.get(f"/api/chat/conversations/{conv.id}").json()
    assert detail["title"] == "Existing thread title"
    assert len(detail["messages"]) == 2
    assert detail["messages"][1]["confirmations"][0]["state"] == "pending"


def test_escalation_preview_is_read_only_and_returns_live_diagnostics(
    as_viewer, viewer, db, monkeypatch
):
    from sqlmodel import select

    from app.integrations.tautulli import tautulli
    from app.models import Conversation, Escalation, Message

    viewer.tautulli_user_id = 42
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_activity():
        return {
            "stream_count": 1,
            "sessions": [
                {
                    "session_key": "s-1",
                    "user_id": "42",
                    "title": "Dune: Part Two",
                    "full_title": "Dune: Part Two",
                    "player": "Apple TV 4K",
                    "state": "playing",
                    "transcode_decision": "transcode",
                    "video_decision": "transcode",
                }
            ],
        }

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)

    resp = as_viewer.get("/api/chat/escalation-preview")
    assert resp.status_code == 200
    data = resp.json()
    assert data["severity"] == "degraded"
    assert data["session_count"] == 1
    assert data["active_stream"] == {
        "title": "Dune: Part Two",
        "player": "Apple TV 4K",
        "is_transcoding": True,
    }

    # Read-only: zero conversations, messages, or escalations created.
    assert db.exec(select(Conversation)).all() == []
    assert db.exec(select(Message)).all() == []
    assert db.exec(select(Escalation)).all() == []


@pytest.mark.parametrize("bad_summary", ["", "   ", "\n\t  "])
def test_submit_escalation_rejects_blank_summary(as_viewer, db, bad_summary):
    from sqlmodel import select

    from app.models import Conversation, Escalation, Message

    resp = as_viewer.post("/api/chat/escalate", json={"summary": bad_summary})
    assert resp.status_code == 422
    assert db.exec(select(Conversation)).all() == []
    assert db.exec(select(Message)).all() == []
    assert db.exec(select(Escalation)).all() == []


def test_submit_escalation_standalone_saves_report_without_creating_thread(
    as_viewer, viewer, db, monkeypatch
):
    from sqlmodel import select

    from app.integrations.tautulli import tautulli
    from app.models import Conversation, Escalation, Message

    viewer.tautulli_user_id = 42
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_activity():
        return {
            "stream_count": 2,
            "sessions": [
                {
                    "session_key": "s-2",
                    "user_id": "42",
                    "title": "Interstellar",
                    "full_title": "Interstellar",
                    "player": "Apple TV",
                    "state": "buffering",
                    "transcode_decision": "transcode",
                    "video_decision": "transcode",
                }
            ],
        }

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)

    resp = as_viewer.post(
        "/api/chat/escalate",
        json={"summary": "  Audio goes out of sync after 10 minutes on Apple TV  "},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["conversation_id"] is None
    assert data["message"]

    # Standalone report must NOT create a Conversation or Message row.
    assert db.exec(select(Conversation)).all() == []
    assert db.exec(select(Message)).all() == []

    escalations = db.exec(select(Escalation)).all()
    assert len(escalations) == 1
    assert escalations[0].user_id == viewer.id
    assert escalations[0].conversation_id is None
    assert escalations[0].summary == "Audio goes out of sync after 10 minutes on Apple TV"
    diagnostics = json.loads(escalations[0].context_json)
    assert diagnostics["sessions"][0]["title"] == "Interstellar"


def test_submit_escalation_with_active_conversation_links_and_appends_outcome(
    as_viewer, viewer, db
):
    from sqlmodel import select

    from app.models import Conversation, Escalation, Message, MessageRole

    conv = Conversation(user_id=viewer.id or 0, title="Apple TV audio issue")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(
        Message(
            conversation_id=conv.id or 0,
            role=MessageRole.USER,
            content="Audio lags on Apple TV",
        )
    )
    db.commit()

    resp = as_viewer.post(
        "/api/chat/escalate",
        json={
            "summary": "Audio lags after 10 minutes on Apple TV 4K",
            "conversation_id": conv.id,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["ok"] is True
    assert data["conversation_id"] == conv.id
    assert data["message"]

    escalations = db.exec(select(Escalation)).all()
    assert len(escalations) == 1
    assert escalations[0].conversation_id == conv.id
    assert escalations[0].summary == "Audio lags after 10 minutes on Apple TV 4K"

    msgs = db.exec(
        select(Message)
        .where(Message.conversation_id == conv.id)
        .order_by(Message.id)
    ).all()
    assert len(msgs) == 2
    assert msgs[1].role == MessageRole.ASSISTANT
    assert msgs[1].content == data["message"]

    # Attempting to link another user's conversation returns 404.
    from app.models import User

    other_user = User(plex_uuid="uuid-other-user", plex_user_id=999, username="other-viewer")
    db.add(other_user)
    db.commit()
    db.refresh(other_user)
    other_conv = Conversation(user_id=other_user.id or 0, title="Other private chat")
    db.add(other_conv)
    db.commit()
    db.refresh(other_conv)
    forbidden = as_viewer.post(
        "/api/chat/escalate",
        json={"summary": "Test report", "conversation_id": other_conv.id},
    )
    assert forbidden.status_code == 404
    assert forbidden.json()["error_code"] == "conversation_not_found"


def _stub_arr_for_download(monkeypatch, *, in_library: bool = True):
    """Radarr and Sonarr configured, returning one title (in library by default)."""
    from app.integrations.arr import radarr, sonarr

    for client in (radarr, sonarr):
        monkeypatch.setattr(type(client), "configured", property(lambda self: True))

    async def lookup(term):
        return [{"title": term, "year": None, "tmdbId": 27205, "tvdbId": 9001}]

    async def get_ext(_external_id):
        if not in_library:
            return None
        return {
            "id": 101,
            "title": "Library Item",
            "tmdbId": 27205,
            "tvdbId": 9001,
            "monitored": True,
            "hasFile": False,
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
                {"seasonNumber": 2, "monitored": True, "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 8}},
            ],
            "tags": [],
        }

    for client in (radarr, sonarr):
        monkeypatch.setattr(client, "lookup", lookup)
        monkeypatch.setattr(client, "get_by_external_id", get_ext)


@respx.mock
def test_chat_flow_download_media_movie_kickstart(as_viewer, monkeypatch):
    """A movie kickstart for a library item shows a card. Nothing is searched until the user confirms."""
    from app.integrations.arr import radarr

    dispatched = []

    async def fake_add_movie(*args, **kwargs):
        dispatched.append(kwargs)
        return {
            "ok": True,
            "action": "searched_existing",
            "already_existed": True,
            "movie_id": 55,
            "title": "Inception",
            "year": 2010,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "MoviesSearch"},
            "message": "Movie 'Inception' already exists in Radarr. Initiated search.",
        }

    _stub_arr_for_download(monkeypatch, in_library=True)
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_kick_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_kick_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_kick_1","name":"download_media","arguments":{"title":"Inception","media_type":"movie","year":2010}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":'
                    '{"text":"Ετοίμασα την αναζήτηση για το **Inception**. Πάτα επιβεβαίωση."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_kick_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Kickstart Inception"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    card = next(e for e in events if e["type"] == "confirmation")
    assert card["kind"] == "download_media"
    assert card["payload"]["download"]["title"] == "Inception"
    assert card["payload"]["download"]["media_type"] == "movie"
    assert dispatched == []
    assert events[-1]["type"] == "done"

    follow_up = json.loads(respx.calls[1].request.content)
    result_payload = json.loads(follow_up["input"][0]["result"][0]["text"])
    assert "created_new" not in result_payload
    assert "note" in result_payload


@respx.mock
def test_chat_flow_download_media_series_kickstart(as_viewer, monkeypatch):
    """A season kickstart shows a card for that season. Nothing is searched until confirmed."""
    from app.integrations.arr import sonarr

    dispatched = []

    async def fake_add_series(*args, **kwargs):
        dispatched.append(kwargs)
        return {
            "ok": True,
            "action": "searched_existing_season",
            "already_existed": True,
            "series_id": 77,
            "title": "Severance",
            "year": 2022,
            "season": 2,
            "has_file": False,
            "search_initiated": True,
            "command": {"name": "SeasonSearch"},
            "message": "Initiated search for season 2 of Severance on Sonarr.",
        }

    _stub_arr_for_download(monkeypatch)
    monkeypatch.setattr(sonarr, "add_or_search_series", fake_add_series)

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_son_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_son_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_son_1","name":"download_media","arguments":{"title":"Severance","media_type":"show","season":2}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Ετοίμασα την αναζήτηση για τη σεζόν 2."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_son_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Search season 2 of Severance on Sonarr"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    card = next(e for e in events if e["type"] == "confirmation")
    assert card["kind"] == "download_media"
    assert card["payload"]["download"]["season"] == 2
    assert dispatched == []


@respx.mock
def test_chat_flow_download_media_service_error_handling(as_viewer, monkeypatch):
    """When Radarr is unconfigured, download_media returns structured error diagnosis to the agent."""
    from app.integrations.arr import radarr

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_err_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_err_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_err_1","name":"download_media","arguments":{"title":"Gladiator","media_type":"movie"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":'
                    '{"text":"• Could not kickstart **Gladiator**: Radarr is not configured on this server.\\n• The download manager may be offline.\\n[Options: Try again | Check downloads | Notify Thanos]"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_err_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Kickstart Gladiator"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    kinds = [e["type"] for e in events]

    assert "tool" in kinds
    assert "text" in kinds

    follow_up = json.loads(respx.calls[1].request.content)
    result_payload = json.loads(follow_up["input"][0]["result"][0]["text"])
    assert result_payload["ok"] is False
    assert result_payload["error_diagnosis"] == "Radarr is not configured on this server."
    assert result_payload["search_fired"] is False

    text = "".join(e["text"] for e in events if e["type"] == "text")
    assert "Gladiator" in text
    assert "Radarr is not configured" in text


@respx.mock
def test_chat_flow_subtitles_interstellar_emits_confirmation_and_completes(as_viewer, monkeypatch):
    """Multi-turn subtitle request for Interstellar emits confirmation card without hitting loop cap."""
    from app import subtitles
    from app.integrations.omnisub import omnisub

    interstellar = {
        "key": "movie:157336",
        "media_type": "movie",
        "title": "Interstellar",
        "year": 2014,
        "tmdb_id": 157336,
        "tvdb_id": None,
        "has_file": True,
        "poster": "https://img/interstellar.jpg",
        "seasons": [],
    }

    async def fake_find(query, media_type=None, year=None, limit=4):
        return [interstellar]

    async def fake_lookup(body):
        return {
            "title": "Interstellar",
            "year": 2014,
            "language": "el",
            "episodes": [{"episode_name": "Interstellar", "state": "requestable", "source": "embedded"}],
            "summary": {"available": 0, "requestable": 1, "unavailable": 0},
        }

    async def fake_caps():
        return {"max_episodes": 30, "languages": ["el"], "can_retranslate": True}

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(omnisub, "capabilities", fake_caps)

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_sub_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_sub_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_sub_1","name":"check_subtitles","arguments":{"title":"Interstellar"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_sub_2"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_sub_2",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_sub_2","name":"request_subtitles","arguments":{"title":"Interstellar","media_type":"movie"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Ετοίμασα το αίτημα ελληνικών υποτίτλων για το Interstellar."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_sub_3","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Interstellar"})
    assert response.status_code == 200

    events = parse_sse(response.text)
    card = next(e for e in events if e["type"] == "confirmation")
    assert card["kind"] == "request_subtitles"
    assert card["payload"]["subtitle"]["title"] == "Interstellar"
    assert card["payload"]["subtitle"]["media_type"] == "movie"
    text = "".join(e["text"] for e in events if e["type"] == "text")
    assert "Interstellar" in text
    assert "tool-round cap" not in text


@respx.mock
def test_chat_flow_wrapup_turn_after_max_rounds_avoids_cap_error(as_viewer, monkeypatch):
    """If tool rounds reach MAX_TOOL_ROUNDS, a final tool-less wrap-up turn finishes cleanly."""
    from app import subtitles
    from app.agent import loop as loop_module
    from app.integrations.omnisub import omnisub

    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 2)

    interstellar = {
        "key": "movie:157336",
        "media_type": "movie",
        "title": "Interstellar",
        "year": 2014,
        "tmdb_id": 157336,
        "tvdb_id": None,
        "has_file": True,
        "poster": None,
        "seasons": [],
    }

    async def fake_find(query, media_type=None, year=None, limit=4):
        return [interstellar]

    async def fake_lookup(body):
        return {
            "title": "Interstellar",
            "year": 2014,
            "language": "el",
            "episodes": [{"episode_name": "Interstellar", "state": "requestable", "source": "embedded"}],
            "summary": {"available": 0, "requestable": 1, "unavailable": 0},
        }

    async def fake_caps():
        return {"max_episodes": 30, "languages": ["el"]}

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(omnisub, "capabilities", fake_caps)

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_w_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_w_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_w_1","name":"check_subtitles","arguments":{"title":"Interstellar"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_w_2"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_w_2",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_w_2","name":"request_subtitles","arguments":{"title":"Interstellar"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Πάτα Επιβεβαίωση στην κάρτα για το Interstellar."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_w_3","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Interstellar subtitles"})
    assert response.status_code == 200
    events = parse_sse(response.text)
    assert any(e["type"] == "confirmation" and e["kind"] == "request_subtitles" for e in events)
    text = "".join(e["text"] for e in events if e["type"] == "text")
    assert "Interstellar" in text
    assert "tool-round cap" not in text

    wrapup_body = json.loads(respx.calls[2].request.content)
    assert "tools" not in wrapup_body


@respx.mock
def test_chat_flow_duplicate_tool_call_short_circuits(as_viewer, monkeypatch):
    """Repeated identical tool calls return duplicate_tool_call without re-running the handler."""
    from app import subtitles
    from app.integrations.omnisub import omnisub

    calls = 0

    async def fake_find(query, media_type=None, year=None, limit=4):
        nonlocal calls
        calls += 1
        return []

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_dup_1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_dup_1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_dup_1","name":"check_subtitles","arguments":{"title":"UnknownFilm"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_dup_2"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_dup_2",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_dup_2","name":"check_subtitles","arguments":{"title":"UnknownFilm"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Δεν βρέθηκε στον server."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_dup_3","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Subs for UnknownFilm"})
    assert response.status_code == 200
    assert calls == 1
    follow_up = json.loads(respx.calls[2].request.content)
    dup_payload = json.loads(follow_up["input"][0]["result"][0]["text"])
    assert "already run in this turn" in dup_payload["error"]


@pytest.mark.asyncio
async def test_check_media_enriches_list_shaped_tv_downloads_with_speed_eta_and_stuck_options(
    viewer, db, monkeypatch
):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex
    from app.integrations.qbittorrent import qbittorrent

    async def fake_sonarr_describe(title, year=None, season=None):
        return {
            "title": "Severance",
            "year": 2022,
            "media_type": "show",
            "in_library": True,
            "available": True,
            "episode_file_count": 3,
            "episode_count": 9,
            "tags": [3],
            "seasons": [
                {"season": 2, "episode_file_count": 3, "episode_count": 9},
            ],
            "downloads": [
                {
                    "season": 2,
                    "episode": 4,
                    "status": "downloading",
                    "progress_percent": 55.0,
                    "time_left": "00:12:00",
                    "error": None,
                }
            ],
        }

    import time
    from app.integrations.download_health import _tracker

    _tracker.reset()

    async def fake_non_seeding_torrents():
        return [
            {
                "hash": "hash-sev-s02e04",
                "name": "Severance.S02E04.1080p",
                "state": "stalled",
                "raw_state": "stalledDL",
                "progress": 55.0,
                "download_speed": 0,
                "download_speed_human": "0 B/s",
                "eta": 720,
                "eta_human": "12m",
                "seeds": 0,
                "peers": 0,
                "last_activity": time.time() - 3600,
            }
        ]

    async def fake_user_tags(username):
        return {3}

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(
        qbittorrent, "get_non_seeding_torrents_summary", fake_non_seeding_torrents
    )

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Severance", media_type="show")

    assert isinstance(payload["downloading"], list)
    ep = payload["downloading"][0]
    assert ep["download_speed"] == "0 B/s"
    assert ep["eta"] == "12m"
    assert ep["stuck"] is True
    assert ep["stuck_reason"] == "no_seeds"
    assert ep["needs_owner"] is True

    widget = payload["_widgets"][0]
    assert widget["kind"] == "media_status"
    assert widget["downloading"]["speed"] == "0 B/s"
    assert widget["downloading"]["eta"] == "12m"
    assert widget["downloading"]["stuck"] is True
    assert widget["downloading"]["needs_owner"] is True

    options = payload.get("_options") or []
    assert any("stuck" in (opt.get("prompt") or "").lower() for opt in options)


@pytest.mark.asyncio
async def test_check_media_forwards_radarr_queue_only_time_left_to_media_status_widget(
    viewer, db, monkeypatch
):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex
    from app.integrations.qbittorrent import qbittorrent

    async def fake_radarr_describe(title, year=None):
        return {
            "title": "Dune: Part Two",
            "year": 2024,
            "media_type": "movie",
            "in_library": True,
            "available": False,
            "tags": [7],
            "download": {
                "status": "downloading",
                "progress_percent": 42.5,
                "time_left": "00:15:32",
                "error": None,
            },
        }

    async def fake_user_tags(username):
        return {7}

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "describe", fake_radarr_describe)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Dune: Part Two", media_type="movie")

    assert isinstance(payload["downloading"], dict)
    assert payload["downloading"]["time_left"] == "00:15:32"

    widget = payload["_widgets"][0]
    assert widget["kind"] == "media_status"
    assert widget["downloading"]["eta"] == "00:15:32"
    assert widget["downloading"]["progress_percent"] == 42.5


@pytest.mark.asyncio
async def test_check_media_handles_empty_tv_downloads_list(viewer, db, monkeypatch):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex
    from app.integrations.qbittorrent import qbittorrent

    async def fake_sonarr_describe(title, year=None, season=None):
        return {
            "title": "Severance",
            "year": 2022,
            "media_type": "show",
            "in_library": True,
            "available": False,
            "tags": [3],
            "downloads": [],
        }

    async def fake_find_user_download(user, query, telemetry=None):
        return None

    async def fake_user_tags(username):
        return {3}

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", fake_find_user_download)

    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Severance", media_type="show")

    assert payload.get("downloading") is None
    assert payload["_widgets"][0]["downloading"] is None
def test_unconfigured_gemini_emits_assistant_not_configured(as_viewer, monkeypatch):
    """When Gemini is not configured, the SSE stream emits the structured code."""
    from app.agent.gemini import gemini

    monkeypatch.setattr(gemini, "api_key", None)

    response = as_viewer.post("/api/chat/stream", json={"message": "hello"})
    assert response.status_code == 200
    events = parse_sse(response.text)
    assert events[-1] == {"type": "error", "code": "assistant_not_configured"}


@pytest.mark.parametrize(
    "exc",
    [
        TimeoutError("upstream timed out"),
        httpx.ReadTimeout("timed out"),
        httpx.ConnectError("connection refused"),
        ConnectionResetError("peer reset"),
    ],
)
def test_stream_classifies_timeout_and_transport_exceptions_as_unreachable(
    as_viewer, monkeypatch, exc
):
    """Timeout and upstream transport errors escaping run_turn map to assistant_unreachable."""
    from app.routers import chat as chat_router

    async def failing_turn(*args, **kwargs):
        raise exc
        yield  # pragma: no cover

    monkeypatch.setattr(chat_router, "run_turn", failing_turn)

    response = as_viewer.post("/api/chat/stream", json={"message": "hello"})
    assert response.status_code == 200
    events = parse_sse(response.text)
    assert events[-1] == {"type": "error", "code": "assistant_unreachable"}


def test_stream_classifies_unexpected_exception_as_assistant_error(as_viewer, monkeypatch):
    """Non-transport unexpected exceptions escaping run_turn fall back to assistant_error."""
    from app.routers import chat as chat_router

    async def failing_turn(*args, **kwargs):
        raise RuntimeError("boom")
        yield  # pragma: no cover

    monkeypatch.setattr(chat_router, "run_turn", failing_turn)

    response = as_viewer.post("/api/chat/stream", json={"message": "hello"})
    assert response.status_code == 200
    events = parse_sse(response.text)
    assert events[-1] == {"type": "error", "code": "assistant_error"}


@respx.mock
def test_failed_stream_writes_no_conversation_message_or_rate_limit_event(
    as_viewer, viewer, db, monkeypatch
):
    """A failed /chat/stream (429 exhaustion or open breaker) must leave zero DB rows."""
    from sqlmodel import select

    from app.agent.gemini import breaker, gemini
    from app.config import settings
    from app.models import Conversation, Message, RateLimitEvent

    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 10)
    monkeypatch.setattr(settings, "gemini_enable_google_search", False)
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    monkeypatch.setattr(settings, "gemini_rate_limit_cooldown", 12.0)
    monkeypatch.setattr(gemini, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(429, json={"error": "quota"})
    )

    # First call exhausts all models with 429 and sets per-model cooldown (does not trip breaker).
    r1 = as_viewer.post("/api/chat/stream", json={"message": "hello during outage"})
    assert r1.status_code == 200
    ev1 = parse_sse(r1.text)
    assert ev1[-1] == {"type": "error", "code": "assistant_rate_limited:12"}
    assert route.call_count == 2
    assert breaker.is_open is False

    # Second call fails fast because both models are in 429 cooldown.
    r2 = as_viewer.post("/api/chat/stream", json={"message": "retry while open"})
    assert r2.status_code == 200
    ev2 = parse_sse(r2.text)
    assert ev2[-1]["type"] == "error"
    assert ev2[-1]["code"].startswith("assistant_rate_limited:")
    assert route.call_count == 2  # did not hit Gemini again

    db.expire_all()
    assert db.exec(select(Conversation)).all() == []
    assert db.exec(select(Message)).all() == []
    assert db.exec(select(RateLimitEvent)).all() == []


@respx.mock
def test_retry_failed_first_turn_and_followup_turn_produce_single_rows(
    as_viewer, viewer, db, monkeypatch
):
    """Retrying a failed first turn and a failed follow-up turn produces no orphans or duplicates."""
    from sqlmodel import col, select

    from app.agent.gemini import breaker, gemini
    from app.config import settings
    from app.models import Conversation, Message, MessageRole, RateLimitEvent

    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 10)
    monkeypatch.setattr(settings, "gemini_enable_google_search", False)
    monkeypatch.setattr(gemini, "models", ["gemini-primary"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    respx.post(ENDPOINT).mock(
        side_effect=[
            # 1) First turn fails with 429
            httpx.Response(429, json={"error": "quota"}),
            # 2) Retry of first turn succeeds
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_1"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"First answer"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_1","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # 3) Follow-up turn fails with 429
            httpx.Response(429, json={"error": "quota"}),
            # 4) Retry of follow-up turn succeeds
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_2"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Second answer"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    # Failed first turn -> zero DB writes
    r_fail1 = as_viewer.post("/api/chat/stream", json={"message": "First question"})
    assert parse_sse(r_fail1.text)[-1]["type"] == "error"
    assert parse_sse(r_fail1.text)[-1]["code"].startswith("assistant_rate_limited:")
    gemini.clear_rate_limit_cooldowns()

    db.expire_all()
    assert db.exec(select(Conversation)).all() == []
    assert db.exec(select(Message)).all() == []
    assert db.exec(select(RateLimitEvent)).all() == []

    # Retry first turn -> 1 conversation, 1 user msg, 1 assistant msg, 1 rate limit event
    r_ok1 = as_viewer.post("/api/chat/stream", json={"message": "First question"})
    ev_ok1 = parse_sse(r_ok1.text)
    assert ev_ok1[-1]["type"] == "done"
    conv_id = ev_ok1[-1]["conversation_id"]
    assert isinstance(conv_id, int)

    db.expire_all()
    convs = db.exec(select(Conversation)).all()
    msgs = db.exec(select(Message).order_by(col(Message.id).asc())).all()
    events_rl = db.exec(select(RateLimitEvent)).all()
    assert len(convs) == 1
    assert [(m.role, m.content) for m in msgs] == [
        (MessageRole.USER, "First question"),
        (MessageRole.ASSISTANT, "First answer"),
    ]
    assert len(events_rl) == 1

    # Failed follow-up turn -> still only the original 2 messages and 1 rate limit event
    r_fail2 = as_viewer.post(
        "/api/chat/stream",
        json={"message": "Second question", "conversation_id": conv_id},
    )
    assert parse_sse(r_fail2.text)[-1]["type"] == "error"
    assert parse_sse(r_fail2.text)[-1]["code"].startswith("assistant_rate_limited:")
    gemini.clear_rate_limit_cooldowns()

    db.expire_all()
    assert len(db.exec(select(Conversation)).all()) == 1
    assert len(db.exec(select(Message)).all()) == 2
    assert len(db.exec(select(RateLimitEvent)).all()) == 1

    # Retry follow-up turn -> 1 conversation, 2 user msgs, 2 assistant msgs, 2 rate limit events
    r_ok2 = as_viewer.post(
        "/api/chat/stream",
        json={"message": "Second question", "conversation_id": conv_id},
    )
    ev_ok2 = parse_sse(r_ok2.text)
    assert ev_ok2[-1] == {"type": "done", "conversation_id": conv_id}

    db.expire_all()
    msgs2 = db.exec(select(Message).order_by(col(Message.id).asc())).all()
    assert [(m.role, m.content) for m in msgs2] == [
        (MessageRole.USER, "First question"),
        (MessageRole.ASSISTANT, "First answer"),
        (MessageRole.USER, "Second question"),
        (MessageRole.ASSISTANT, "Second answer"),
    ]
    assert len(db.exec(select(RateLimitEvent)).all()) == 2


@respx.mock
def test_tool_confirmation_in_new_conversation_persists_valid_conversation_id(
    as_viewer, viewer, db, monkeypatch
):
    """A tool confirmation in a brand-new conversation materializes and persists a valid conversation_id."""
    from sqlmodel import col, select

    from app.config import settings
    from app.integrations.plex_discover import plex_discover
    from app.models import Conversation, Message, MessageRole, RateLimitEvent
    from app.security import encrypt_token

    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 10)
    viewer.plex_token_encrypted = encrypt_token("token-confirm-test")
    db.add(viewer)
    db.commit()

    async def fake_search(query, token, *, media_type=None, limit=6):
        return [
            {
                "title": "Arrival",
                "year": 2016,
                "media_type": "movie",
                "rating_key": "rk-arrival",
                "guid": "plex://movie/arrival",
                "summary": "",
                "thumb": None,
            }
        ]

    async def fake_add(rating_key, token):
        return True

    plex_discover.search = fake_search  # type: ignore[method-assign]
    plex_discover.add_to_watchlist = fake_add  # type: ignore[method-assign]

    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_c1"}',
                    '{"event_type":"interaction.completed","interaction":{"id":"int_c1",'
                    '"status":"requires_action","steps":[{"type":"function_call",'
                    '"id":"call_c1","name":"request_media","arguments":{"title":"Arrival"}}]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Confirm Arrival below."}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_c2","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "Request Arrival"})
    assert response.status_code == 200
    events = parse_sse(response.text)

    confirm_event = next(e for e in events if e["type"] == "confirmation")
    done_event = events[-1]
    assert done_event["type"] == "done"
    conv_id = done_event["conversation_id"]
    assert isinstance(conv_id, int) and conv_id > 0

    db.expire_all()
    convs = db.exec(select(Conversation)).all()
    assert len(convs) == 1
    assert convs[0].id == conv_id
    assert len(db.exec(select(RateLimitEvent)).all()) == 1

    # Confirming the token must find the persisted conversation and append the outcome message.
    confirm_resp = as_viewer.post(
        "/api/chat/confirm",
        json={"token": confirm_event["token"], "rating_key": "rk-arrival"},
    )
    assert confirm_resp.status_code == 200
    assert confirm_resp.json()["ok"] is True

    db.expire_all()
    msgs = db.exec(
        select(Message)
        .where(Message.conversation_id == conv_id)
        .order_by(col(Message.id).asc())
    ).all()
    assert msgs[0].role == MessageRole.USER
    assert msgs[0].content == "Request Arrival"
    assert msgs[1].role == MessageRole.ASSISTANT
    assert "Confirm Arrival below." in msgs[1].content
    # Confirmation card state in assistant message was synced to "resolved"
    stored_confirmations = json.loads(msgs[1].confirmations_json or "[]")
    assert stored_confirmations[0]["state"] == "resolved"
    assert len(msgs) == 3
    assert msgs[2].role == MessageRole.ASSISTANT


@respx.mock
@pytest.mark.parametrize(
    ("locale", "expected_fragment"),
    [
        ("en", "couldn't produce a reply"),
        ("el", "Δεν κατάφερα να ετοιμάσω απάντηση"),
    ],
)
def test_empty_model_turn_emits_localized_fallback_before_done(
    as_viewer, viewer, db, locale, expected_fragment
):
    """When Gemini completes with no text, widgets, confirmations, or options,
    run_turn emits and persists a localized fallback message before done."""
    viewer.locale = locale
    db.add(viewer)
    db.commit()

    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_empty"}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_empty","status":"completed","steps":[]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    response = as_viewer.post("/api/chat/stream", json={"message": "hello"})
    assert response.status_code == 200
    events = parse_sse(response.text)

    text_events = [e for e in events if e.get("type") == "text"]
    assert len(text_events) == 1
    assert expected_fragment in text_events[0]["text"]
    assert events[-1]["type"] == "done"

    conv_id = events[-1]["conversation_id"]
    detail = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    assert detail.status_code == 200
    assistant_msgs = [m for m in detail.json()["messages"] if m["role"] == "assistant"]
    assert len(assistant_msgs) == 1
    assert expected_fragment in assistant_msgs[0]["content"]


@pytest.mark.asyncio
async def test_check_media_arr_only_movie_attaches_stuck_verdict_without_extra_telemetry(
    viewer, db, monkeypatch
):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.download_health import _tracker
    from app.integrations.plex import plex
    from app.integrations.pulsarr import pulsarr
    from app.integrations.qbittorrent import qbittorrent

    _tracker.reset()
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fake_lookup(term):
        return [{"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134}]

    async def fake_get_by_external_id(tmdb_id):
        return {
            "id": 101,
            "tmdbId": 693134,
            "title": "Dune: Part Two",
            "year": 2024,
            "hasFile": False,
            "monitored": True,
            "tags": [7],
        }

    async def fake_queue():
        return [
            {
                "id": 1,
                "movieId": 101,
                "title": "Dune.Part.Two.2024.1080p.WEB-DL",
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [
                    {"messages": ["Not enough free space in /mnt/media/movies"]}
                ],
                "size": 10_000_000_000,
                "sizeleft": 0,
                "timeleft": None,
            }
        ]

    async def fake_user_tags(username):
        return {7}

    telemetry_calls = 0

    async def spy_find_user_download(*args, **kwargs):
        nonlocal telemetry_calls
        telemetry_calls += 1
        return None

    monkeypatch.setattr(radarr, "lookup", fake_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_external_id)
    monkeypatch.setattr(radarr, "get_queue", fake_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", spy_find_user_download)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Dune: Part Two", media_type="movie")

    assert telemetry_calls == 0
    dl = payload["downloading"]
    assert isinstance(dl, dict)
    assert dl["stuck"] is True
    assert dl["stuck_reason"] == "no_space"
    assert dl["stuck_explanation"]
    assert "/mnt/media/movies" not in dl["stuck_explanation"]
    assert dl["needs_owner"] is True

    widget = payload["_widgets"][0]
    assert widget["kind"] == "media_status"
    assert widget["downloading"]["stuck"] is True
    assert widget["downloading"]["stuck_reason"] == "no_space"
    assert widget["downloading"]["needs_owner"] is True
    assert widget["downloading"]["speed"] is None
    assert widget["downloading"]["eta"] is None

    options = payload.get("_options") or []
    assert any("stuck" in (opt.get("prompt") or "").lower() for opt in options)


@pytest.mark.asyncio
async def test_check_media_arr_only_multi_episode_show_attaches_per_episode_stuck_verdicts(
    viewer, db, monkeypatch
):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.download_health import _tracker
    from app.integrations.plex import plex
    from app.integrations.pulsarr import pulsarr
    from app.integrations.qbittorrent import qbittorrent

    _tracker.reset()
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test")
    monkeypatch.setattr(sonarr, "api_key", "sonarr-key")
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", None)

    async def fake_lookup(term):
        return [{"title": "Severance", "year": 2022, "tvdbId": 371980}]

    async def fake_get_by_external_id(tvdb_id):
        return {
            "id": 201,
            "tvdbId": 371980,
            "title": "Severance",
            "year": 2022,
            "monitored": True,
            "tags": [3],
            "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 9},
            "seasons": [
                {
                    "seasonNumber": 2,
                    "monitored": True,
                    "statistics": {
                        "episodeFileCount": 0,
                        "totalEpisodeCount": 9,
                        "percentOfEpisodes": 0,
                    },
                }
            ],
        }

    async def fake_queue():
        return [
            {
                "id": 10,
                "seriesId": 201,
                "title": "Severance.S02E01.1080p.WEB-DL",
                "status": "downloading",
                "size": 2_000_000_000,
                "sizeleft": 1_000_000_000,
                "timeleft": "00:15:00",
                "episode": {"seasonNumber": 2, "episodeNumber": 1},
            },
            {
                "id": 11,
                "seriesId": 201,
                "title": "Severance.S02E02.1080p.WEB-DL",
                "status": "completed",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "statusMessages": [
                    {"messages": ["No files found are eligible for import in /srv/downloads/sev"]}
                ],
                "size": 2_000_000_000,
                "sizeleft": 0,
                "timeleft": None,
                "episode": {"seasonNumber": 2, "episodeNumber": 2},
            },
        ]

    async def fake_user_tags(username):
        return {3}

    telemetry_calls = 0

    async def spy_find_user_download(*args, **kwargs):
        nonlocal telemetry_calls
        telemetry_calls += 1
        return None

    monkeypatch.setattr(sonarr, "lookup", fake_lookup)
    monkeypatch.setattr(sonarr, "get_by_external_id", fake_get_by_external_id)
    monkeypatch.setattr(sonarr, "get_queue", fake_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", spy_find_user_download)

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Severance", media_type="show")

    assert telemetry_calls == 0
    downloads = payload["downloading"]
    assert isinstance(downloads, list)
    assert len(downloads) == 2

    ep2, ep1 = downloads
    assert ep2["episode"] == 2
    assert ep2["stuck"] is True
    assert ep2["stuck_reason"] == "import_failed"
    assert ep2["stuck_explanation"]
    assert "/srv/downloads/sev" not in ep2["stuck_explanation"]
    assert ep2["needs_owner"] is True

    assert ep1["episode"] == 1
    assert "stuck" not in ep1
    assert "needs_owner" not in ep1

    widget = payload["_widgets"][0]
    assert widget["kind"] == "media_status"
    assert widget["downloading"]["stuck"] is True
    assert widget["downloading"]["stuck_reason"] == "import_failed"
    assert widget["downloading"]["needs_owner"] is True
    assert widget["downloading"]["speed"] is None

    options = payload.get("_options") or []
    assert any("stuck" in (opt.get("prompt") or "").lower() for opt in options)


@pytest.mark.asyncio
async def test_check_media_mixed_setup_preserves_arr_stuck_verdict_while_enriching_qb(
    viewer, db, monkeypatch
):
    from app.agent.handlers import ToolContext, check_media
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex import plex
    from app.integrations.pulsarr import pulsarr
    from app.integrations.qbittorrent import qbittorrent

    async def fake_radarr_describe(title, year=None):
        return {
            "title": "Dune: Part Two",
            "year": 2024,
            "media_type": "movie",
            "in_library": True,
            "available": False,
            "tags": [7],
            "download": {
                "status": "stalled",
                "progress_percent": 100.0,
                "time_left": None,
                "estimated_completion": None,
                "error": None,
                "stuck": True,
                "stuck_reason": "no_space",
                "stuck_explanation": "The server has run out of storage space.",
                "needs_owner": True,
            },
        }

    async def fake_non_seeding_torrents():
        return [
            {
                "hash": "hash-dune-2",
                "name": "Dune.Part.Two.2024.1080p",
                "state": "seeding",
                "raw_state": "uploading",
                "progress": 100.0,
                "download_speed": 8_500_000,
                "download_speed_human": "8.5 MB/s",
                "eta": 250,
                "eta_human": "4m 10s",
                "seeds": 10,
                "peers": 2,
            }
        ]

    async def fake_user_tags(username):
        return {7}

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(plex, "base_url", None)
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test")
    monkeypatch.setattr(radarr, "describe", fake_radarr_describe)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(
        qbittorrent, "get_non_seeding_torrents_summary", fake_non_seeding_torrents
    )

    viewer.locale = "en"
    ctx = ToolContext(user=viewer, session=db)
    payload = await check_media(ctx, title="Dune: Part Two", media_type="movie")

    dl = payload["downloading"]
    assert dl["download_speed"] == "8.5 MB/s"
    assert dl["eta"] == "4m 10s"
    assert dl["stuck"] is True
    assert dl["stuck_reason"] == "no_space"
    assert dl["needs_owner"] is True

    widget = payload["_widgets"][0]["downloading"]
    assert widget["speed"] == "8.5 MB/s"
    assert widget["eta"] == "4m 10s"
    assert widget["stuck"] is True
    assert widget["stuck_reason"] == "no_space"
    assert widget["needs_owner"] is True


def test_arr_and_downloads_share_stuck_tracker_identity_key():
    from app.integrations.download_health import queue_record_identity
    from app.integrations.downloads import _norm_key, clean_torrent_name

    record = {"title": "Severance.S02E02.1080p.WEB-DL-FLUX"}
    fallback = clean_torrent_name(record["title"])

    arr_key = queue_record_identity(record, "show")
    dl_key = queue_record_identity(record, "show", torrent=None, fallback_title=fallback)

    assert arr_key == dl_key == f"show:{_norm_key(record['title'])}"
    assert queue_record_identity(record, "show", torrent={"hash": "AbCd1234"}) == "abcd1234"


def test_stream_chat_returns_structured_validation_and_lookup_errors(as_viewer, owner, db):
    import base64

    from app.models import Conversation, SubtitleRequest

    # 1. Empty message without image -> 400 empty_message
    empty_resp = as_viewer.post("/api/chat/stream", json={"message": "   "})
    assert empty_resp.status_code == 400
    assert empty_resp.json() == {
        "detail": "Message or image is required.",
        "error_code": "empty_message",
    }

    # 2. Missing image_mime_type / image_base64 pair -> 400 invalid_image_payload
    partial_img = as_viewer.post(
        "/api/chat/stream",
        json={"message": "check this", "image_base64": base64.b64encode(b"abc").decode()},
    )
    assert partial_img.status_code == 400
    assert partial_img.json() == {
        "detail": "Both image_base64 and image_mime_type are required when attaching an image.",
        "error_code": "invalid_image_payload",
    }

    # 3. Unsupported image MIME type -> 400 unsupported_image_type
    bad_mime = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "check this",
            "image_base64": base64.b64encode(b"abc").decode(),
            "image_mime_type": "image/gif",
        },
    )
    assert bad_mime.status_code == 400
    assert bad_mime.json() == {
        "detail": "Unsupported image_mime_type. Allowed: image/jpeg, image/png, image/webp.",
        "error_code": "unsupported_image_type",
    }

    # 4. Invalid base64 payload -> 400 invalid_image_payload
    bad_b64 = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "check this",
            "image_base64": "not!!valid@@base64",
            "image_mime_type": "image/png",
        },
    )
    assert bad_b64.status_code == 400
    assert bad_b64.json() == {
        "detail": "Invalid base64 image payload.",
        "error_code": "invalid_image_payload",
    }

    # 5. Empty decoded image payload -> 400 invalid_image_payload
    empty_img = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "check this",
            "image_base64": "data:image/png;base64,",
            "image_mime_type": "image/png",
        },
    )
    assert empty_img.status_code == 400
    assert empty_img.json() == {
        "detail": "Image size must be between 1 byte and 4 MB.",
        "error_code": "invalid_image_payload",
    }

    # 6. Oversized image (> 4 MB) -> 400 image_too_large
    oversized_b64 = base64.b64encode(b"\x00" * (4 * 1024 * 1024 + 1)).decode("ascii")
    too_large = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "check this",
            "image_base64": oversized_b64,
            "image_mime_type": "image/jpeg",
        },
    )
    assert too_large.status_code == 400
    assert too_large.json() == {
        "detail": "Image size must be between 1 byte and 4 MB.",
        "error_code": "image_too_large",
    }

    # 7. Missing subtitle_request_id -> 404 subtitle_request_not_found
    missing_sub = as_viewer.post(
        "/api/chat/stream",
        json={"message": "help with subtitles", "subtitle_request_id": 999999},
    )
    assert missing_sub.status_code == 404
    assert missing_sub.json() == {
        "detail": "Subtitle request not found",
        "error_code": "subtitle_request_not_found",
    }

    # 8. Foreign subtitle_request_id -> 403 subtitle_request_forbidden
    owner_sub = SubtitleRequest(
        user_id=owner.id,
        omnisub_id="od-owner-private",
        media_type="movie",
        title="Arrival",
        year=2016,
        status="in_progress",
    )
    db.add(owner_sub)
    db.commit()
    db.refresh(owner_sub)

    forbidden_sub = as_viewer.post(
        "/api/chat/stream",
        json={"message": "help with subtitles", "subtitle_request_id": owner_sub.id},
    )
    assert forbidden_sub.status_code == 403
    assert forbidden_sub.json() == {
        "detail": "Not allowed to access this subtitle request",
        "error_code": "subtitle_request_forbidden",
    }

    # 9. Missing and foreign conversation_id -> 404 conversation_not_found
    missing_conv = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hello", "conversation_id": 999999},
    )
    assert missing_conv.status_code == 404
    assert missing_conv.json() == {
        "detail": "Conversation not found",
        "error_code": "conversation_not_found",
    }

    owner_conv = Conversation(user_id=owner.id, title="Owner thread")
    db.add(owner_conv)
    db.commit()
    db.refresh(owner_conv)

    foreign_conv = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hello", "conversation_id": owner_conv.id},
    )
    assert foreign_conv.status_code == 404
    assert foreign_conv.json() == {
        "detail": "Conversation not found",
        "error_code": "conversation_not_found",
    }


def test_chat_prepare_escalation_and_conversation_detail_return_structured_404(
    as_viewer, owner, db
):
    from app.models import Conversation

    owner_conv = Conversation(user_id=owner.id, title="Private owner chat")
    db.add(owner_conv)
    db.commit()
    db.refresh(owner_conv)

    for conv_id in (999999, owner_conv.id):
        prep_resp = as_viewer.post(
            "/api/chat/prepare-escalation",
            json={"summary": "Buffering on Apple TV", "conversation_id": conv_id},
        )
        assert prep_resp.status_code == 404
        assert prep_resp.json() == {
            "detail": "Conversation not found",
            "error_code": "conversation_not_found",
        }

        detail_resp = as_viewer.get(f"/api/chat/conversations/{conv_id}")
        assert detail_resp.status_code == 404
        assert detail_resp.json() == {
            "detail": "Conversation not found",
            "error_code": "conversation_not_found",
        }


@pytest.mark.asyncio
async def test_prepare_download_media_propagates_sonarr_outage_instead_of_not_found(
    viewer, db, monkeypatch
):
    """When media_type is omitted and Radarr returns [] while Sonarr fails, propagate Sonarr outage."""
    from app.agent import handlers
    from app.agent.handlers import ToolContext
    from app.integrations.arr import radarr, sonarr
    from app.integrations.base import IntegrationError

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rk")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sk")

    async def empty_radarr(_title):
        return []

    async def failing_sonarr(_title):
        raise IntegrationError("sonarr", "Sonarr connection refused")

    monkeypatch.setattr(radarr, "lookup", empty_radarr)
    monkeypatch.setattr(sonarr, "lookup", failing_sonarr)

    viewer.locale = "en"
    res = await handlers.prepare_download_media(
        ToolContext(user=viewer, session=db), title="Severance"
    )
    assert res["ok"] is False
    assert res["service"] == "sonarr"
    assert res["retryable"] is True
    assert "Not found" not in (res.get("message") or "")
    assert "Sonarr" not in (res.get("message") or "")


@pytest.mark.asyncio
async def test_get_download_status_exposes_partial_maintenance_and_localizes_labels(
    viewer, db, monkeypatch
):
    """Partial maintenance in get_download_status exposes structured keys and hides raw service names."""
    from app.agent import handlers
    from app.agent.handlers import ToolContext
    from app.integrations.arr import radarr, sonarr
    from app.integrations.qbittorrent import qbittorrent

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rk")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sk")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    async def fake_telemetry(_user):
        return {
            "available": True,
            "downloads": [],
            "reason": "Radarr is in maintenance mode",
            "total_download_speed_human": "0 B/s",
        }

    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry", fake_telemetry
    )

    viewer.locale = "el"
    res = await handlers.get_download_status(ToolContext(user=viewer, session=db))
    assert res["maintenance"] is True
    assert res["maintenance_services"] == ["radarr"]
    assert res.get("maintenance_note")
    assert "radarr" not in (res.get("note") or "").lower()
    assert "radarr" not in (res.get("maintenance_note") or "").lower()


def test_chat_structured_http_errors_and_retry_after_header(
    as_viewer, viewer, db, monkeypatch
):
    """Chat router returns structured error_codes, Retry-After on 429, and rejects oversized base64 before decode."""
    from app.agent.loop import record_usage
    from app.config import settings
    from app.routers import chat as chat_router

    # 1. Empty message -> structured empty_message
    r_empty = as_viewer.post("/api/chat/stream", json={"message": "   "})
    assert r_empty.status_code == 400
    assert r_empty.json()["error_code"] == "empty_message"

    # 2. Unsupported image mime -> structured unsupported_image_type
    r_mime = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hi", "image_base64": "AAAA", "image_mime_type": "image/gif"},
    )
    assert r_mime.status_code == 400
    assert r_mime.json()["error_code"] == "unsupported_image_type"

    # 3. Oversized base64 string -> rejected by length bound before b64decode
    decode_called = False
    orig_decode = chat_router.base64.b64decode

    def _spy_decode(*args, **kwargs):
        nonlocal decode_called
        if args and isinstance(args[0], (str, bytes)) and len(args[0]) > 1000:
            decode_called = True
        return orig_decode(*args, **kwargs)

    monkeypatch.setattr(chat_router.base64, "b64decode", _spy_decode)
    huge_b64 = "A" * (chat_router.MAX_IMAGE_BASE64_CHARS + 10)
    r_big = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hi", "image_base64": huge_b64, "image_mime_type": "image/png"},
    )
    assert r_big.status_code == 400
    assert r_big.json()["error_code"] == "image_too_large"
    assert decode_called is False
    monkeypatch.setattr(chat_router.base64, "b64decode", orig_decode)

    # 4. Missing conversation -> structured conversation_not_found
    r_missing = as_viewer.get("/api/chat/conversations/999999")
    assert r_missing.status_code == 404
    assert r_missing.json()["error_code"] == "conversation_not_found"

    # 5. Rate limit 429 includes Retry-After >= 1 header
    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 1)
    record_usage(db, viewer)
    r_429 = as_viewer.post("/api/chat/stream", json={"message": "blocked"})
    assert r_429.status_code == 429
    assert int(r_429.headers["Retry-After"]) >= 1
    assert r_429.json()["detail"]["code"] == "rate_limited"


def test_chat_stream_zero_cooldown_breaker_omits_zero_suffix(as_viewer, monkeypatch):
    """When breaker is open with 0s remaining, stream emits assistant_unavailable (not :0)."""
    from app.agent.gemini import breaker, gemini

    monkeypatch.setattr(gemini, "api_key", "test-key")
    monkeypatch.setattr(type(breaker), "is_open", property(lambda self: True))
    monkeypatch.setattr(breaker, "retry_after", lambda: 0)

    resp = as_viewer.post("/api/chat/stream", json={"message": "hello"})
    assert resp.status_code == 200
    events = parse_sse(resp.text)
    assert events == [{"type": "error", "code": "assistant_unavailable"}]







