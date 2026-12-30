"""Tests for composite & secondary SQLite indexes and idempotent startup creation."""

from __future__ import annotations

from sqlalchemy import inspect, text
from sqlmodel import SQLModel, create_engine

import app.db as db_mod
from app import models  # noqa: F401 - register SQLModel metadata

EXPECTED_INDEXES: dict[str, set[str]] = {
    "users": {"ix_users_role"},
    "conversations": {"ix_conversations_user_id_updated_at"},
    "messages": {"ix_messages_conversation_id_id"},
    "escalations": {
        "ix_escalations_conversation_id",
        "ix_escalations_user_id_created_at",
        "ix_escalations_status_created_at",
        "ix_escalations_created_at",
    },
    "request_audit": {
        "ix_request_audit_user_id_created_at",
        "ix_request_audit_user_id_result_created_at",
        "ix_request_audit_user_id_external_id",
    },
    "rate_limit_events": {"ix_rate_limit_events_user_id_created_at"},
    "subtitle_requests": {
        "ix_subtitle_requests_user_id_created_at_id",
        "ix_subtitle_requests_user_id_status_seen_at",
    },
}


def test_composite_and_secondary_indexes_created_and_migrated_idempotently(tmp_path, monkeypatch):
    """Fresh init_db creates all composite/secondary indexes and _ensure_missing_indexes backfills legacy DBs."""
    db_file = tmp_path / "indexes.db"
    test_engine = create_engine(f"sqlite:///{db_file}", connect_args={"check_same_thread": False})
    monkeypatch.setattr(db_mod, "engine", test_engine)

    try:
        SQLModel.metadata.create_all(test_engine)

        # Verify all expected indexes exist on a freshly created DB.
        inspector = inspect(test_engine)
        for table_name, expected in EXPECTED_INDEXES.items():
            present = {idx["name"] for idx in inspector.get_indexes(table_name)}
            assert expected.issubset(present), f"Missing {expected - present} on {table_name}"

        # Simulate a legacy SQLite DB by dropping all of the composite/secondary indexes.
        with test_engine.begin() as conn:
            for expected in EXPECTED_INDEXES.values():
                for idx_name in expected:
                    conn.execute(text(f'DROP INDEX IF EXISTS "{idx_name}"'))

        inspector = inspect(test_engine)
        for table_name, expected in EXPECTED_INDEXES.items():
            present = {idx["name"] for idx in inspector.get_indexes(table_name)}
            assert not (expected & present)

        # Running _ensure_missing_indexes twice must recreate every index idempotently.
        db_mod._ensure_missing_indexes()
        db_mod._ensure_missing_indexes()

        inspector = inspect(test_engine)
        for table_name, expected in EXPECTED_INDEXES.items():
            present = {idx["name"] for idx in inspector.get_indexes(table_name)}
            assert expected.issubset(present), f"Failed to backfill {expected - present} on {table_name}"

        # Verify SQLite's query planner uses the new composite indexes on hot queries.
        hot_queries = [
            (
                "SELECT id FROM conversations WHERE user_id = 1 ORDER BY updated_at DESC LIMIT 30",
                "ix_conversations_user_id_updated_at",
            ),
            (
                "SELECT id FROM escalations WHERE conversation_id = 1",
                "ix_escalations_conversation_id",
            ),
            (
                "SELECT id FROM escalations WHERE user_id = 1 ORDER BY created_at DESC LIMIT 10",
                "ix_escalations_user_id_created_at",
            ),
            (
                "SELECT id FROM rate_limit_events WHERE user_id = 1 AND created_at >= '2026-01-01' ORDER BY created_at ASC",
                "ix_rate_limit_events_user_id_created_at",
            ),
            (
                "SELECT id FROM subtitle_requests WHERE user_id = 1 ORDER BY created_at DESC, id DESC LIMIT 20",
                "ix_subtitle_requests_user_id_created_at_id",
            ),
            (
                "SELECT id FROM subtitle_requests WHERE user_id = 1 AND status = 'completed' AND seen_at IS NULL",
                "ix_subtitle_requests_user_id_status_seen_at",
            ),
            (
                "SELECT id FROM users WHERE role = 'admin'",
                "ix_users_role",
            ),
            (
                "SELECT id FROM escalations WHERE status = 'open' ORDER BY created_at DESC LIMIT 100",
                "ix_escalations_status_created_at",
            ),
        ]
        with test_engine.connect() as conn:
            for sql, expected_index in hot_queries:
                plan = " ".join(
                    str(row[-1]) for row in conn.execute(text(f"EXPLAIN QUERY PLAN {sql}")).fetchall()
                )
                assert expected_index in plan, f"Expected {expected_index} in query plan: {plan}"
    finally:
        test_engine.dispose()
