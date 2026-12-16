"""Structured HTTP errors with stable machine-readable error codes.

Keeping `detail` as a sanitized human-readable string while attaching a
top-level `error_code` lets the frontend localize errors cleanly without
breaking callers that expect `detail` to be a string.
"""

from __future__ import annotations

from fastapi import HTTPException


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
