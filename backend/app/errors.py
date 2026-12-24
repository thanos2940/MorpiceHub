"""Structured HTTP errors with stable machine-readable error codes.

Keeping `detail` as a sanitized human-readable string while attaching a
top-level `error_code` lets the frontend localize errors cleanly without
breaking callers that expect `detail` to be a string.
"""

from __future__ import annotations

from dataclasses import dataclass
import logging
from typing import Any

from fastapi import HTTPException, status
from fastapi.responses import JSONResponse

from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    format_service_unavailable_reason,
    sanitize_error_message,
)


class StructuredHTTPException(HTTPException):
    """HTTPException carrying a stable `error_code` alongside a safe `detail`."""

    def __init__(
        self,
        *,
        status_code: int,
        error_code: str,
        detail: str,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(status_code=status_code, detail=detail, headers=headers)
        self.error_code = error_code


def retry_after_seconds(exc: BaseException | None) -> int | None:
    """Return non-negative retry-after seconds for open circuit breakers, else None."""
    if isinstance(exc, CircuitBreakerOpenError):
        return max(0, int(exc.retry_after))
    return None


def retry_after_headers(exc: BaseException | None) -> dict[str, str] | None:
    """Return a `Retry-After` header dict for open circuit breakers, else None."""
    retry_s = retry_after_seconds(exc)
    if retry_s is not None:
        return {"Retry-After": str(retry_s)}
    return None


@dataclass(frozen=True, slots=True)
class DegradationMetadata:
    """Normalized degradation diagnostics extracted from an upstream failure."""

    reason: str
    maintenance: bool = False
    retry_after: int | None = None

    def as_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"reason": self.reason}
        if self.maintenance:
            payload["maintenance"] = True
        if self.retry_after is not None:
            payload["retry_after"] = self.retry_after
        return payload


def extract_degradation_metadata(
    exc: BaseException,
    *,
    service_label: str | None = None,
) -> DegradationMetadata:
    """Extract sanitized ``reason``, ``maintenance``, and ``retry_after`` from an error.

    Handles ``ServiceMaintenanceError``, ``CircuitBreakerOpenError``,
    ``IntegrationError``, and generic exceptions without leaking secrets or
    raw stack traces.
    """
    if isinstance(exc, ServiceMaintenanceError):
        reason = (
            format_service_unavailable_reason(service_label, exc)
            if service_label
            else sanitize_error_message(exc.public_message)
        )
        return DegradationMetadata(reason=reason, maintenance=True, retry_after=None)

    if isinstance(exc, CircuitBreakerOpenError):
        retry_s = retry_after_seconds(exc)
        reason = (
            format_service_unavailable_reason(service_label, exc)
            if service_label
            else sanitize_error_message(exc.public_message)
        )
        return DegradationMetadata(reason=reason, maintenance=False, retry_after=retry_s)

    if isinstance(exc, IntegrationError):
        reason = (
            format_service_unavailable_reason(service_label, exc)
            if service_label
            else sanitize_error_message(exc)
        )
        return DegradationMetadata(reason=reason, maintenance=False, retry_after=None)

    return DegradationMetadata(
        reason=sanitize_error_message(exc),
        maintenance=False,
        retry_after=None,
    )


def map_integration_error(
    exc: IntegrationError,
    *,
    fallback_error_code: str = "upstream_unavailable",
    fallback_detail: str | None = None,
    maintenance_detail: str | None = None,
    breaker_detail: str | None = None,
    logger: logging.Logger | None = None,
    log_context: str | None = None,
    fallback_log_level: int = logging.WARNING,
) -> StructuredHTTPException:
    """Map an IntegrationError subclass to a StructuredHTTPException.

    - `ServiceMaintenanceError` -> HTTP 503 (`service_in_maintenance`), no `Retry-After`, INFO log.
    - `CircuitBreakerOpenError` -> HTTP 503 (`service_temporarily_unavailable`), `Retry-After`, INFO log.
    - Other `IntegrationError` -> HTTP 502 (`fallback_error_code`), no `Retry-After`, `fallback_log_level` log.
    """
    if isinstance(exc, ServiceMaintenanceError):
        if logger is not None and log_context:
            logger.info("%s (maintenance mode): %s", log_context, exc)
        return StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_in_maintenance",
            detail=maintenance_detail if maintenance_detail is not None else exc.public_message,
        )

    if isinstance(exc, CircuitBreakerOpenError):
        if logger is not None and log_context:
            logger.info("%s (circuit breaker open): %s", log_context, exc)
        return StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_temporarily_unavailable",
            detail=breaker_detail if breaker_detail is not None else exc.public_message,
            headers=retry_after_headers(exc),
        )

    if logger is not None and log_context:
        logger.log(fallback_log_level, "%s: %s", log_context, exc)
    return StructuredHTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        error_code=fallback_error_code,
        detail=fallback_detail if fallback_detail is not None else exc.public_message,
    )


def integration_error_response(
    exc: IntegrationError,
    *,
    fallback_error_code: str = "upstream_unavailable",
    fallback_detail: str | None = None,
    maintenance_detail: str | None = None,
    breaker_detail: str | None = None,
    logger: logging.Logger | None = None,
    log_context: str | None = None,
    fallback_log_level: int = logging.WARNING,
) -> JSONResponse:
    """Map an IntegrationError subclass directly to a JSONResponse."""
    http_exc = map_integration_error(
        exc,
        fallback_error_code=fallback_error_code,
        fallback_detail=fallback_detail,
        maintenance_detail=maintenance_detail,
        breaker_detail=breaker_detail,
        logger=logger,
        log_context=log_context,
        fallback_log_level=fallback_log_level,
    )
    return JSONResponse(
        status_code=http_exc.status_code,
        content={"detail": http_exc.detail, "error_code": http_exc.error_code},
        headers=http_exc.headers,
    )
