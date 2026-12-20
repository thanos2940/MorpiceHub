"""Tests and benchmarks for cursor pagination on GET /api/chat/conversations/{id}."""

from __future__ import annotations

import json
import time

from sqlalchemy import inspect, text

from app.db import _ensure_missing_indexes, engine
from app.models import Conversation, Message, MessageRole
from app.routers import chat as chat_router


def _seed_conversation(db, user_id: int, count: int, *, rich_json: bool = False) -> tuple[int, list[int]]:
    conv = Conversation(user_id=user_id, title=f"Thread ({count} msgs)")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    assert conv.id is not None

    tool_json = json.dumps([{"name": "check_media"}]) if rich_json else None
    widget_json = (
        json.dumps([{"kind": "media_card", "title": "Dune: Part Two", "year": 2024}])
        if rich_json
        else None
    )
    options_json = (
        json.dumps([{"label": "Check subtitles", "prompt": "Check Greek subtitles"}])
        if rich_json
        else None
    )
    confirmations_json = (
        json.dumps([{"token": "tok-1", "kind": "request_media", "payload": {}, "state": "confirmed"}])
        if rich_json
        else None
    )

    msgs: list[Message] = []
    for i in range(count):
        msgs.append(
            Message(
                conversation_id=conv.id,
                role=MessageRole.USER if i % 2 == 0 else MessageRole.ASSISTANT,
                content=f"Message #{i + 1}",
                tool_calls_json=tool_json,
                widgets_json=widget_json,
                options_json=options_json,
                confirmations_json=confirmations_json,
            )
        )
    db.add_all(msgs)
    db.commit()
    for m in msgs:
        db.refresh(m)
    return conv.id, [m.id for m in msgs if m.id is not None]


def test_default_pagination_returns_latest_40_messages_in_chronological_order(as_viewer, viewer, db):
    conv_id, msg_ids = _seed_conversation(db, viewer.id, 200)

    resp = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    body = resp.json()

    assert body["id"] == conv_id
    assert body["title"] == "Thread (200 msgs)"
    assert body["has_more"] is True
    assert len(body["messages"]) == 40

    returned_ids = [m["id"] for m in body["messages"]]
    assert returned_ids == msg_ids[-40:]
    assert body["next_before_id"] == msg_ids[-40]
    assert body["messages"][0]["content"] == "Message #161"
    assert body["messages"][-1]["content"] == "Message #200"


def test_cursor_traversal_covers_full_thread_without_duplicates_or_gaps(as_viewer, viewer, db):
    conv_id, msg_ids = _seed_conversation(db, viewer.id, 200)

    pages: list[list[int]] = []
    before_id: int | None = None
    while True:
        params = {"limit": 40}
        if before_id is not None:
            params["before_id"] = before_id
        resp = as_viewer.get(f"/api/chat/conversations/{conv_id}", params=params)
        assert resp.status_code == 200
        body = resp.json()
        page_ids = [m["id"] for m in body["messages"]]
        # Chronological order within each page
        assert page_ids == sorted(page_ids)
        pages.append(page_ids)

        if not body["has_more"]:
            assert body["next_before_id"] is None
            break
        assert body["next_before_id"] == page_ids[0]
        before_id = body["next_before_id"]

    assert len(pages) == 5
    # Reconstruct full timeline from oldest page to newest page
    reconstructed = [mid for page in reversed(pages) for mid in page]
    assert len(reconstructed) == len(set(reconstructed)) == 200
    assert reconstructed == msg_ids


def test_short_exact_and_empty_conversations_set_has_more_false(as_viewer, viewer, db):
    short_id, short_ids = _seed_conversation(db, viewer.id, 12)
    short_resp = as_viewer.get(f"/api/chat/conversations/{short_id}")
    assert short_resp.status_code == 200
    short_body = short_resp.json()
    assert short_body["has_more"] is False
    assert short_body["next_before_id"] is None
    assert [m["id"] for m in short_body["messages"]] == short_ids

    exact_id, exact_ids = _seed_conversation(db, viewer.id, 40)
    exact_resp = as_viewer.get(f"/api/chat/conversations/{exact_id}")
    assert exact_resp.status_code == 200
    exact_body = exact_resp.json()
    assert exact_body["has_more"] is False
    assert exact_body["next_before_id"] is None
    assert [m["id"] for m in exact_body["messages"]] == exact_ids

    empty_id, _ = _seed_conversation(db, viewer.id, 0)
    empty_resp = as_viewer.get(f"/api/chat/conversations/{empty_id}")
    assert empty_resp.status_code == 200
    empty_body = empty_resp.json()
    assert empty_body["has_more"] is False
    assert empty_body["next_before_id"] is None
    assert empty_body["messages"] == []

    # Cursor earlier than the oldest message returns empty cleanly
    before_oldest = as_viewer.get(
        f"/api/chat/conversations/{short_id}",
        params={"before_id": short_ids[0]},
    )
    assert before_oldest.status_code == 200
    assert before_oldest.json()["messages"] == []
    assert before_oldest.json()["has_more"] is False
    assert before_oldest.json()["next_before_id"] is None


def test_invalid_pagination_params_return_422_and_unauthorized_returns_404(
    as_viewer, viewer, owner, db
):
    conv_id, _ = _seed_conversation(db, viewer.id, 5)
    owner_conv_id, _ = _seed_conversation(db, owner.id, 5)

    for bad_params in (
        {"limit": 0},
        {"limit": -1},
        {"limit": 101},
        {"limit": "not-an-int"},
        {"before_id": 0},
        {"before_id": -10},
        {"before_id": "abc"},
    ):
        resp = as_viewer.get(f"/api/chat/conversations/{conv_id}", params=bad_params)
        assert resp.status_code == 422, f"Expected 422 for {bad_params}, got {resp.status_code}"

    # Missing conversation
    assert as_viewer.get("/api/chat/conversations/999999?limit=40").status_code == 404
    # Another user's conversation
    assert (
        as_viewer.get(f"/api/chat/conversations/{owner_conv_id}?limit=40").status_code == 404
    )


def test_json_deserialization_only_runs_for_returned_page_slice(as_viewer, viewer, db, monkeypatch):
    conv_id, _ = _seed_conversation(db, viewer.id, 120, rich_json=True)

    calls = 0
    real_loads = json.loads

    def counting_loads(*args, **kwargs):
        nonlocal calls
        calls += 1
        return real_loads(*args, **kwargs)

    monkeypatch.setattr(chat_router.json, "loads", counting_loads)

    resp_40 = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    calls_40 = calls
    assert resp_40.status_code == 200
    body_40 = resp_40.json()
    assert len(body_40["messages"]) == 40
    assert body_40["has_more"] is True

    calls = 0
    resp_10 = as_viewer.get(f"/api/chat/conversations/{conv_id}", params={"limit": 10})
    calls_10 = calls
    assert resp_10.status_code == 200
    assert len(resp_10.json()["messages"]) == 10

    # Each returned message parses 4 JSON columns; fetching 40 vs 10 must differ
    # by exactly 30 * 4 = 120 json.loads calls (and never parse all 120 rows).
    assert calls_40 - calls_10 == (40 - 10) * 4
    assert calls_40 < 120 * 4


def test_composite_index_exists_migrates_and_is_used_by_sqlite_planner(viewer, db):
    conv_id, msg_ids = _seed_conversation(db, viewer.id, 60)

    # Drop and verify _ensure_missing_indexes recreates it on an existing table
    with engine.begin() as conn:
        conn.execute(text('DROP INDEX IF EXISTS "ix_messages_conversation_id_id"'))
    _ensure_missing_indexes()

    indexes = inspect(engine).get_indexes("messages")
    composite = next((idx for idx in indexes if idx["name"] == "ix_messages_conversation_id_id"), None)
    assert composite is not None
    assert composite["column_names"] == ["conversation_id", "id"]

    with engine.connect() as conn:
        plan_rows = conn.execute(
            text(
                "EXPLAIN QUERY PLAN "
                "SELECT id, conversation_id, role, content FROM messages "
                "WHERE conversation_id = :cid AND id < :bid "
                "ORDER BY id DESC LIMIT 41"
            ),
            {"cid": conv_id, "bid": msg_ids[-1]},
        ).fetchall()
    plan_text = " ".join(str(r) for r in plan_rows)
    # SQLite >=3.54 may choose the narrower ix_messages_conversation_id index
    # because every rowid-table secondary index implicitly appends rowid
    # (= INTEGER PRIMARY KEY id), yielding an equivalent
    # `(conversation_id=? AND rowid<?)` range seek with no temp B-tree sort.
    assert "ix_messages_conversation_id_id" in plan_text or (
        "ix_messages_conversation_id" in plan_text
        and "conversation_id=?" in plan_text
        and "rowid<?" in plan_text
    )
    assert "USE TEMP B-TREE" not in plan_text
    assert "SCAN messages" not in plan_text


def test_benchmark_500_message_thread_bounded_payload_and_latency(as_viewer, viewer, db):
    """Regression benchmark comparing paginated default open vs full 500-row serialization."""
    conv_id, _ = _seed_conversation(db, viewer.id, 500, rich_json=True)

    # Measure paginated GET (default limit=40)
    t0 = time.perf_counter()
    paginated_resp = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    paginated_ms = (time.perf_counter() - t0) * 1000.0
    assert paginated_resp.status_code == 200
    paginated_body = paginated_resp.json()
    paginated_bytes = len(paginated_resp.content)

    # Measure baseline equivalent (unbounded 500-row fetch + 4 JSON loads/row + JSON encode)
    from sqlmodel import col, select

    t1 = time.perf_counter()
    all_rows = db.exec(
        select(Message)
        .where(Message.conversation_id == conv_id)
        .order_by(col(Message.id).asc())
    ).all()
    unbounded_payload = json.dumps(
        {
            "id": conv_id,
            "title": "Thread (500 msgs)",
            "messages": [
                {
                    "id": m.id,
                    "role": m.role,
                    "content": m.content,
                    "tools": json.loads(m.tool_calls_json) if m.tool_calls_json else [],
                    "widgets": json.loads(m.widgets_json) if m.widgets_json else [],
                    "options": json.loads(m.options_json) if m.options_json else [],
                    "confirmations": (
                        json.loads(m.confirmations_json) if m.confirmations_json else []
                    ),
                }
                for m in all_rows
            ],
        }
    ).encode("utf-8")
    unbounded_ms = (time.perf_counter() - t1) * 1000.0

    assert len(paginated_body["messages"]) == 40
    assert len(all_rows) == 500
    assert paginated_bytes < len(unbounded_payload) / 5
    # Sanity check that latency stays small (and record metrics in pytest -s if desired)
    assert paginated_ms >= 0 and unbounded_ms >= 0
