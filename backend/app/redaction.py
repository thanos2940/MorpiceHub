"""Shared secret redaction and upstream error message sanitization.

Used by IntegrationError, direct HTTP clients, and Plex log analysis so
query-string credentials (and their URL-encoded variants) never leak into
HTTP responses or server logs.
"""

from __future__ import annotations

import html
import re

# Matches sensitive query parameters and their URL-encoded forms:
#   ?apikey=secret, &X-Plex-Token=tok, %26api_key%3Dval, token=abc, key=xyz, password=pw
# Delimiter-aware prefix avoids false positives on identifiers like rating_key=123.
_SECRET_PARAM_RE = re.compile(
    r"(?P<prefix>(?:^|[?&;\s'\"(,]|%26|%3[fF]))"
    r"(?P<name>X(?:-|\%2[dD])Plex(?:-|\%2[dD])Token|api(?:_?|\%5[fF])key|token|key|password)"
    r"(?P<sep>=|%3[dD])"
    r"(?P<value>(?:(?!%26|%23|%20|%0[aAdD])[^\s&'\"<>#),;])+)",
    re.IGNORECASE,
)

_AUTH_SCHEME_RE = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+")

# Configured credentials are redacted verbatim wherever they appear, which also
# catches them in places no parameter pattern can (paths, webhook URLs, bodies).
_CONFIGURED_SECRET_ATTRS = (
    "plex_token",
    "tautulli_api_key",
    "radarr_api_key",
    "sonarr_api_key",
    "pulsarr_api_key",
    "omnisub_api_key",
    "qbittorrent_password",
    "gemini_api_key",
    "discord_webhook_url",
    "session_secret",
    "smtp_password",
    "auto_update_token",
)


def _configured_secret_values() -> list[str]:
    try:
        from app.config import settings
    except Exception:  # noqa: BLE001 - redaction must never fail
        return []
    values: list[str] = []
    for attr in _CONFIGURED_SECRET_ATTRS:
        val = getattr(settings, attr, None)
        if isinstance(val, str) and len(val.strip()) >= 4:
            values.append(val.strip())
    # Longest first so a secret containing another is replaced whole.
    return sorted(values, key=len, reverse=True)


_SCRIPT_STYLE_RE = re.compile(
    r"<(script|style)\b[^>]*>.*?</\1>",
    re.IGNORECASE | re.DOTALL,
)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")

DEFAULT_MAX_ERROR_LENGTH = 300


def redact_secrets(text: str) -> str:
    """Scrub sensitive query parameter values and URL-encoded variants."""
    if not text:
        return ""
    for value in _configured_secret_values():
        text = text.replace(value, "[redacted]")
    text = _SECRET_PARAM_RE.sub(r"\g<prefix>\g<name>\g<sep>[redacted]", text)
    return _AUTH_SCHEME_RE.sub(r"\1 [redacted]", text)


def sanitize_error_message(
    message: str,
    *,
    max_length: int = DEFAULT_MAX_ERROR_LENGTH,
) -> str:
    """Strip HTML markup, normalize whitespace, redact secrets, and bound length."""
    if not message:
        return ""
    cleaned = _SCRIPT_STYLE_RE.sub(" ", str(message))
    cleaned = _HTML_TAG_RE.sub(" ", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = redact_secrets(cleaned)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    if max_length > 0 and len(cleaned) > max_length:
        if max_length == 1:
            return cleaned[:1]
        cleaned = cleaned[: max_length - 1].rstrip() + "…"
    return cleaned
