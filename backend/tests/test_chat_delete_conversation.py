"""Tests for DELETE /api/chat/conversations/{conversation_id}."""

from __future__ import annotations

from sqlalchemy import text
from sqlmodel import select

from app.db import engine
from app.models import Conversation, Escalation, EscalationStatus, Message, MessageRole


def test_delete_conversation_removes_conversation_and_messages(as_viewer, viewer, db):
    conv = Conversation(user_id=viewer.id, title="Buffering on Apple TV")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    msg1 = Message(conversation_id=conv_id, role=MessageRole.USER, content="It buffers")
    msg2 = Message(
        conversation_id=conv_id, role=MessageRole.ASSISTANT, content="Checking now"
    )
    db.add(msg1)
    db.add(msg2)
    db.commit()

    resp = as_viewer.delete(f"/api/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}

    db.expire_all()
    assert db.get(Conversation, conv_id) is None
    assert (
        db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []
    )


def test_delete_escalated_conversation_detaches_and_preserves_escalations(
    as_viewer, viewer, db
):
    conv = Conversation(user_id=viewer.id, title="Playback issue")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    msg = Message(conversation_id=conv_id, role=MessageRole.USER, content="Help!")
    esc1 = Escalation(
        user_id=viewer.id,
        conversation_id=conv_id,
        summary="4K stream keeps stalling",
        status=EscalationStatus.OPEN,
    )
    esc2 = Escalation(
        user_id=viewer.id,
        conversation_id=conv_id,
        summary="Follow-up details",
        status=EscalationStatus.ACKNOWLEDGED,
    )
    db.add(msg)
    db.add(esc1)
    db.add(esc2)
    db.commit()
    db.refresh(esc1)
    db.refresh(esc2)
    esc1_id, esc2_id = esc1.id, esc2.id

    resp = as_viewer.delete(f"/api/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}

    db.expire_all()
    assert db.get(Conversation, conv_id) is None
    assert (
        db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []
    )

    kept1 = db.get(Escalation, esc1_id)
    kept2 = db.get(Escalation, esc2_id)
    assert kept1 is not None
    assert kept1.conversation_id is None
    assert kept1.summary == "4K stream keeps stalling"
    assert kept2 is not None
    assert kept2.conversation_id is None
    assert kept2.summary == "Follow-up details"


def test_delete_escalated_conversation_succeeds_on_legacy_sqlite_schema(
    as_viewer, viewer, db
):
    """Existing SQLite DBs without ON DELETE SET NULL must not raise IntegrityError."""
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE escalations"))
        conn.execute(
            text(
                """
                CREATE TABLE escalations (
                    id INTEGER NOT NULL PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    conversation_id INTEGER,
                    summary VARCHAR NOT NULL,
                    context_json VARCHAR,
                    status VARCHAR NOT NULL,
                    admin_reply VARCHAR,
                    replied_at DATETIME,
                    created_at DATETIME NOT NULL,
                    FOREIGN KEY(user_id) REFERENCES users (id),
                    FOREIGN KEY(conversation_id) REFERENCES conversations (id)
                )
                """
            )
        )

    conv = Conversation(user_id=viewer.id, title="Legacy DB thread")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    esc = Escalation(
        user_id=viewer.id,
        conversation_id=conv_id,
        summary="Subtitle sync broken",
        status=EscalationStatus.OPEN,
    )
    db.add(esc)
    db.commit()
    db.refresh(esc)
    esc_id = esc.id

    resp = as_viewer.delete(f"/api/chat/conversations/{conv_id}")
    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}

    db.expire_all()
    assert db.get(Conversation, conv_id) is None
    preserved = db.get(Escalation, esc_id)
    assert preserved is not None
    assert preserved.conversation_id is None


def test_fresh_schema_enforces_on_delete_set_null_for_escalations(viewer, db):
    """Fresh SQLite tables declare ON DELETE SET NULL on escalations.conversation_id."""
    with engine.connect() as conn:
        fk_rows = conn.execute(text("PRAGMA foreign_key_list(escalations)")).mappings().all()

    conv_fks = [r for r in fk_rows if r["from"] == "conversation_id"]
    assert len(conv_fks) == 1
    assert conv_fks[0]["table"] == "conversations"
    assert conv_fks[0]["on_delete"].upper() == "SET NULL"

    conv = Conversation(user_id=viewer.id, title="Raw SQL delete test")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    esc = Escalation(
        user_id=viewer.id,
        conversation_id=conv.id,
        summary="Raw SQL check",
    )
    db.add(esc)
    db.commit()
    db.refresh(esc)

    with engine.begin() as conn:
        conn.execute(text("DELETE FROM conversations WHERE id = :cid"), {"cid": conv.id})

    db.expire_all()
    preserved = db.get(Escalation, esc.id)
    assert preserved is not None
    assert preserved.conversation_id is None


def test_delete_conversation_returns_404_for_missing_id(as_viewer):
    resp = as_viewer.delete("/api/chat/conversations/999999")
    assert resp.status_code == 404
    assert resp.json() == {
        "detail": "Conversation not found",
        "error_code": "conversation_not_found",
    }


def test_delete_conversation_returns_404_for_foreign_conversation(as_viewer, owner, db):
    owners_conv = Conversation(user_id=owner.id, title="Owner private chat")
    db.add(owners_conv)
    db.commit()
    db.refresh(owners_conv)

    resp = as_viewer.delete(f"/api/chat/conversations/{owners_conv.id}")
    assert resp.status_code == 404
    assert resp.json() == {
        "detail": "Conversation not found",
        "error_code": "conversation_not_found",
    }

    db.expire_all()
    assert db.get(Conversation, owners_conv.id) is not None


def test_delete_conversation_uses_bulk_sql_without_loading_message_blobs(as_viewer, viewer, db):
    """Deleting a conversation must use bulk UPDATE/DELETE SQL without SELECTing Message/Escalation rows."""
    from sqlalchemy import event

    conv = Conversation(user_id=viewer.id, title="Large conversation")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    for idx in range(25):
        db.add(
            Message(
                conversation_id=conv_id,
                role=MessageRole.ASSISTANT if idx % 2 else MessageRole.USER,
                content=f"Message blob {idx} " + ("x" * 1024),
                widgets_json='[{"type":"status","data":"large"}]',
            )
        )
    db.add(Escalation(user_id=viewer.id, conversation_id=conv_id, summary="Escalated"))
    db.commit()

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        resp = as_viewer.delete(f"/api/chat/conversations/{conv_id}")
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}

    upper_sql = [s.strip().upper() for s in executed_sql]
    assert not any("SELECT" in s and "FROM MESSAGES" in s for s in upper_sql), executed_sql
    assert not any("SELECT" in s and "FROM ESCALATIONS" in s for s in upper_sql), executed_sql
    assert any(s.startswith("UPDATE ESCALATIONS") for s in upper_sql), executed_sql
    assert any(s.startswith("DELETE FROM MESSAGES") for s in upper_sql), executed_sql
    assert any(s.startswith("DELETE FROM CONVERSATIONS") for s in upper_sql), executed_sql

