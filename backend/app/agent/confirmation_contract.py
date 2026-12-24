"""Typed confirmation execution contract and centralized retryability classifiers.

Every confirmation handler in ``EXECUTE_HANDLERS`` returns a
``ConfirmationResult``.  Failed outcomes (``ok=False``) MUST carry an explicit
boolean ``retryable`` flag so ``execute_confirmation`` and
``POST /api/chat/confirm`` know whether to consume the token, close the card,
persist a failure receipt, and queue a ``failed`` Gemini confirmation delta
(``retryable=False``), or release the token so the user can retry
(``retryable=True``).
"""

from __future__ import annotations

from typing import Any, TypedDict

from app.integrations.base import CircuitBreakerOpenError, ServiceMaintenanceError
from app.integrations.omnisub import OmnisubError
from app.services.admin_ops import AdminOpsError

# Permanent HTTP 4xx rejections from Omnisub that will not succeed on retry
# without an external state change.
PERMANENT_OMNISUB_STATUS_CODES: frozenset[int] = frozenset(
    {400, 401, 403, 404, 409, 422}
)

# AdminOpsError categories representing permanent validation, missing-target,
# or unconfigured-service failures (excluding maintenance / circuit-breaker causes).
PERMANENT_ADMIN_OPS_CATEGORIES: frozenset[str] = frozenset(
    {"bad_request", "not_found", "unprocessable", "unavailable"}
)


class ConfirmationResult(TypedDict, total=False):
    """Canonical result shape returned by confirmation execution handlers."""

    ok: bool
    retryable: bool
    message: str
    error: str
    error_code: str
    error_params: dict[str, Any]
    maintenance: bool
    circuit_breaker_open: bool
    retry_after: int
    conversation_id: int | None
    _confirmation_kind: str


def confirm_ok(message: str, **extra: Any) -> dict[str, Any]:
    """Build a successful confirmation execution result."""
    return {
        **extra,
        "ok": True,
        "message": message,
    }


def confirm_error(
    message: str,
    *,
    retryable: bool,
    **extra: Any,
) -> dict[str, Any]:
    """Build a failed confirmation execution result with an explicit bool retryable."""
    if not isinstance(retryable, bool):
        raise TypeError(
            f"confirm_error requires an explicit bool 'retryable', got {type(retryable).__name__}"
        )
    return {
        **extra,
        "ok": False,
        "retryable": retryable,
        "message": message,
    }


def confirm_permanent_error(message: str, **extra: Any) -> dict[str, Any]:
    """Build a non-retryable (terminal) confirmation failure result."""
    return confirm_error(message, retryable=False, **extra)


def confirm_retryable_error(message: str, **extra: Any) -> dict[str, Any]:
    """Build a retryable (transient) confirmation failure result."""
    return confirm_error(message, retryable=True, **extra)


def validate_confirmation_result(
    result: dict[str, Any],
    *,
    kind: str | None = None,
) -> None:
    """Assert that a failed confirmation result specifies an explicit bool retryable."""
    if not isinstance(result, dict):
        raise ValueError(
            f"Confirmation handler {kind!r} must return a dict, got {type(result).__name__}"
        )
    if result.get("ok"):
        return
    retryable = result.get("retryable")
    if not isinstance(retryable, bool):
        raise ValueError(
            f"Confirmation handler {kind!r} returned ok=False without an explicit bool "
            f"'retryable' field (got {retryable!r})"
        )


def _unwrap_cause(exc: BaseException) -> BaseException:
    """Walk .cause / __cause__ chains to find a maintenance or circuit-breaker root cause."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, (ServiceMaintenanceError, CircuitBreakerOpenError)):
            return cur
        nxt = getattr(cur, "cause", None)
        if not isinstance(nxt, BaseException):
            nxt = cur.__cause__
        cur = nxt
    return exc


def is_omnisub_error_retryable(exc: OmnisubError) -> bool:
    """Classify an OmnisubError as retryable (transient) or permanent."""
    if isinstance(exc, (ServiceMaintenanceError, CircuitBreakerOpenError)):
        return True
    if exc.code == "unreachable":
        return True
    status = exc.status_code
    if status in PERMANENT_OMNISUB_STATUS_CODES:
        return False
    if status == 429 or (status is not None and status >= 500):
        return True
    return True


def is_admin_ops_error_retryable(exc: AdminOpsError) -> bool:
    """Classify an AdminOpsError as retryable (transient) or permanent."""
    cause = _unwrap_cause(exc)
    if isinstance(cause, (ServiceMaintenanceError, CircuitBreakerOpenError)):
        return True
    if exc.category == "upstream":
        return True
    if exc.category in PERMANENT_ADMIN_OPS_CATEGORIES:
        return False
    return True
