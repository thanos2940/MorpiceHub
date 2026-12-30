"""SQLModel tables.

Deliberately small. Gemini's Interactions API holds the model-side conversation
state via ``previous_interaction_id``; we keep our own transcript copy only so
history renders instantly and the UI doesn't depend on Google retaining it.
"""

from datetime import UTC, datetime
from enum import StrEnum

from sqlalchemy import Index
from sqlmodel import Field, SQLModel


def utcnow() -> datetime:
    return datetime.now(UTC)


def ensure_utc(value: datetime) -> datetime:
    """Re-attach UTC to a datetime read back from SQLite.

    SQLite has no timezone type, so SQLAlchemy hands back naive datetimes even
    though we always write aware UTC ones. Without this, arithmetic against
    `utcnow()` raises, and `.isoformat()` emits a bare timestamp that browsers
    interpret as local time.
    """
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


class Role(StrEnum):
    USER = "user"
    ADMIN = "admin"


class MessageRole(StrEnum):
    USER = "user"
    ASSISTANT = "assistant"
    SYSTEM = "system"


class EscalationStatus(StrEnum):
    OPEN = "open"
    ACKNOWLEDGED = "acknowledged"
    RESOLVED = "resolved"


class User(SQLModel, table=True):
    __tablename__ = "users"
    __table_args__ = (
        Index("ix_users_role", "role"),
    )

    id: int | None = Field(default=None, primary_key=True)

    # Plex identity — the anchor for everything else.
    plex_uuid: str = Field(index=True, unique=True)
    plex_user_id: str = Field(index=True)
    username: str
    email: str | None = None
    avatar_url: str | None = None

    # Cross-service mappings, resolved at login and refreshed lazily.
    tautulli_user_id: str | None = Field(default=None, index=True)
    pulsarr_user_id: str | None = None

    # Fernet-encrypted Plex auth token. Needed to write to this user's own
    # watchlist, which is the only input Pulsarr accepts. Never leaves the
    # server and is never returned by any endpoint. See app/security.py.
    plex_token_encrypted: str | None = None

    role: Role = Field(default=Role.USER)
    locale: str = Field(default="el")
    can_request: bool = Field(default=True)

    created_at: datetime = Field(default_factory=utcnow)
    last_seen_at: datetime = Field(default_factory=utcnow)


class Conversation(SQLModel, table=True):
    __tablename__ = "conversations"
    __table_args__ = (
        Index("ix_conversations_user_id_updated_at", "user_id", "updated_at"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)

    # Last interaction id returned by Gemini; chains the next turn's context.
    gemini_interaction_id: str | None = None
    # Model that created gemini_interaction_id; keeps failover sticky across rounds/turns.
    gemini_interaction_model: str | None = None
    # Bounded JSON list of compact confirmation/cancellation outcomes since the last turn.
    pending_deltas_json: str | None = None

    title: str = Field(default="New conversation")
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)


class Message(SQLModel, table=True):
    __tablename__ = "messages"
    __table_args__ = (
        Index("ix_messages_conversation_id_id", "conversation_id", "id"),
    )

    id: int | None = Field(default=None, primary_key=True)
    conversation_id: int = Field(foreign_key="conversations.id", index=True)

    role: MessageRole
    content: str = Field(default="")

    # JSON blob of tool calls made while producing this message, so the UI can
    # replay the "checking your stream…" chips when loading history.
    tool_calls_json: str | None = None
    # JSON blob of rich interactive widgets emitted alongside this message.
    widgets_json: str | None = None
    # JSON blob of quick-reply option pills emitted alongside this message.
    options_json: str | None = None
    # JSON blob of confirmation card snapshots & states emitted on this message.
    confirmations_json: str | None = None

    created_at: datetime = Field(default_factory=utcnow)


class Escalation(SQLModel, table=True):
    __tablename__ = "escalations"
    __table_args__ = (
        Index("ix_escalations_conversation_id", "conversation_id"),
        Index("ix_escalations_user_id_created_at", "user_id", "created_at"),
        Index("ix_escalations_status_created_at", "status", "created_at"),
        Index("ix_escalations_created_at", "created_at"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)
    conversation_id: int | None = Field(
        default=None,
        foreign_key="conversations.id",
        ondelete="SET NULL",
    )

    summary: str
    # Snapshot of the user's session diagnostics at escalation time.
    context_json: str | None = None
    status: EscalationStatus = Field(default=EscalationStatus.OPEN, index=True)
    admin_reply: str | None = None
    replied_at: datetime | None = None

    created_at: datetime = Field(default_factory=utcnow)


ACTIVE_AUDIT_RESULTS: tuple[str, ...] = (
    "submitted",
    "approved",
    "error",
    "queued",
    "pending",
    "requested",
)


class RequestAudit(SQLModel, table=True):
    """Every content request the agent submitted, and what came back.

    Pulsarr owns quota enforcement; this is our own trail for the admin panel
    and for answering "who asked for this?" without digging through Pulsarr.
    """

    __tablename__ = "request_audit"
    __table_args__ = (
        Index("ix_request_audit_user_id_created_at", "user_id", "created_at"),
        Index(
            "ix_request_audit_user_id_result_created_at",
            "user_id",
            "result",
            "created_at",
        ),
        Index("ix_request_audit_user_id_external_id", "user_id", "external_id"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)

    media_type: str  # "movie" | "show"
    title: str
    external_id: str | None = None  # tmdb/tvdb id
    backend: str = Field(default="pulsarr")
    result: str  # "submitted" | "approved" | "rejected" | "error"
    detail: str | None = None

    created_at: datetime = Field(default_factory=utcnow, index=True)


class RateLimitEvent(SQLModel, table=True):
    __tablename__ = "rate_limit_events"
    __table_args__ = (
        Index("ix_rate_limit_events_user_id_created_at", "user_id", "created_at"),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)
    kind: str = Field(default="chat_message")
    created_at: datetime = Field(default_factory=utcnow, index=True)


class PushSubscription(SQLModel, table=True):
    """One device that asked to be notified: a browser's push endpoint and keys.

    The keys are the browser's public half — they let the hub encrypt to that
    device and are useless to anyone else. A device belongs to whoever
    subscribed from it last.
    """

    __tablename__ = "push_subscriptions"

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)
    endpoint: str = Field(index=True, unique=True)
    p256dh: str
    auth: str
    created_at: datetime = Field(default_factory=utcnow)
    last_success_at: datetime | None = None


class ReadyWatch(SQLModel, table=True):
    """Whether a request's "it's on the server" notification has been decided.

    `waiting`: not available when first seen, so the push is owed.
    `sent`: it arrived and the push went out. `skipped`: already there when
    first seen — nothing to announce.
    """

    __tablename__ = "ready_watch"

    audit_id: int = Field(primary_key=True, foreign_key="request_audit.id")
    state: str = Field(default="waiting", index=True)
    checked_at: datetime = Field(default_factory=utcnow)
    available_since: datetime | None = None
    notified_at: datetime | None = None


class SubtitleRequest(SQLModel, table=True):
    """A subtitle request this hub forwarded to Omnisub, and where it stands.

    Omnisub owns the work and is the source of truth for progress. This row is
    the hub's copy: it lets /subtitles render without a round-trip per item,
    scopes requests to the user who made them, and tells the poller which
    requests still need watching and which Plex item to refresh as episodes land.
    """

    __tablename__ = "subtitle_requests"
    __table_args__ = (
        Index(
            "ix_subtitle_requests_user_id_created_at_id",
            "user_id",
            "created_at",
            "id",
        ),
        Index(
            "ix_subtitle_requests_user_id_status_seen_at",
            "user_id",
            "status",
            "seen_at",
        ),
    )

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)
    omnisub_id: str = Field(index=True)

    media_type: str  # "movie" | "show"
    title: str
    year: int | None = None
    tmdb_id: int | None = None
    tvdb_id: int | None = None
    season: int | None = None
    poster: str | None = None
    language: str = Field(default="el")

    # Omnisub's rollup: in_progress | queued | extracting | translating | paused |
    # cancelled | completed | partial | failed | errored | unavailable
    status: str = Field(default="in_progress", index=True)
    # Last per-episode snapshot from Omnisub, JSON. Also how the poller spots
    # which episodes finished since it last looked.
    episodes_json: str | None = None
    # Latest request-level error summary from Omnisub, if any.
    error: str | None = None
    # Recent queue/job logs from Omnisub, JSON list.
    logs_json: str | None = None
    # Plex rating key of the movie or show, resolved at request time.
    plex_rating_key: str | None = None
    # The viewer said the existing Greek subtitles are bad: Omnisub translates
    # again and replaces them.
    retranslate: bool = Field(default=False)
    # Rows filed together by one click (a whole show is one Omnisub request per
    # season); presented and notified as one. None for a single request.
    batch_id: str | None = Field(default=None, index=True)
    # Request-level "why nothing moves" from Omnisub ({"reason", "paused_until"}), JSON.
    throughput_json: str | None = None
    # When the requester last saw this finished on the Subtitles page (the
    # in-app badge for people without push), when the last "partly ready,
    # waiting for the daily limit" push went out (at most one a day), and when
    # the final completion/failure push was sent (prevents duplicate pushes).
    seen_at: datetime | None = None
    last_progress_push_at: datetime | None = None
    notified_at: datetime | None = None

    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)
    completed_at: datetime | None = None


class SharedMutationAudit(SQLModel, table=True):
    """Audit trail for user/admin actions that mutate shared server state."""

    __tablename__ = "shared_mutation_audits"

    id: int | None = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="users.id", index=True)

    kind: str = Field(index=True)
    title: str
    media_type: str | None = None
    detail_json: str | None = None
    revert_data_json: str | None = None

    reverted_at: datetime | None = None
    reverted_by_user_id: int | None = None
    created_at: datetime = Field(default_factory=utcnow, index=True)


class WatchdogStateEntry(SQLModel, table=True):
    """Lightweight key-value persistence for watchdog alert cooldowns and coach state."""

    __tablename__ = "watchdog_state"

    key: str = Field(primary_key=True)
    value: str = Field(default="")
    updated_at: datetime = Field(default_factory=utcnow)


class IntegrationStateEntry(SQLModel, table=True):
    """Persisted runtime control state (e.g. maintenance mode) for each integration."""

    __tablename__ = "integration_state"

    service: str = Field(primary_key=True)
    maintenance: bool = Field(default=False)
    updated_at: datetime = Field(default_factory=utcnow)
    updated_by_user_id: int | None = Field(default=None, foreign_key="users.id")

