"""Cookie signing and at-rest encryption for Plex tokens.

Both keys are derived from SESSION_SECRET via HKDF with distinct `info` labels,
so the signing key and the encryption key are cryptographically independent
despite sharing one configured secret. Rotating SESSION_SECRET invalidates both:
sessions end and stored Plex tokens become undecryptable, which costs users
nothing worse than a re-login.
"""

from __future__ import annotations

import base64
import logging

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from itsdangerous import BadSignature, URLSafeTimedSerializer

from app.config import settings

log = logging.getLogger(__name__)

SESSION_MAX_AGE = 60 * 60 * 24 * 30  # 30 days
COOKIE_NAME = "morpicehub_session"

PIN_COOKIE_NAME = "morpicehub_pin"
PIN_MAX_AGE = 60 * 10  # Plex PINs expire well inside this window


def _derive(info: bytes, length: int = 32) -> bytes:
    return HKDF(
        algorithm=hashes.SHA256(),
        length=length,
        salt=b"morpicehub.v1",
        info=info,
    ).derive(settings.session_secret.encode())


_fernet = Fernet(base64.urlsafe_b64encode(_derive(b"plex-token-encryption")))
_serializer = URLSafeTimedSerializer(
    base64.urlsafe_b64encode(_derive(b"session-cookie")).decode(),
    salt="morpicehub-session",
)


def encrypt_token(token: str) -> str:
    return _fernet.encrypt(token.encode()).decode()


def decrypt_token(ciphertext: str | None) -> str | None:
    """Returns None rather than raising when the token can't be read.

    A rotated SESSION_SECRET makes every stored token undecryptable; callers
    treat that as "no token" and fall back to asking the user to re-link.
    """
    if not ciphertext:
        return None
    try:
        return _fernet.decrypt(ciphertext.encode()).decode()
    except InvalidToken:
        log.warning("Stored Plex token could not be decrypted (secret rotated?)")
        return None


def issue_pin_cookie(pin_id: int, code: str) -> str:
    """Bind a pending Plex PIN to this browser.

    The claim endpoint reads the PIN from this cookie rather than from a URL
    parameter, so knowing or guessing someone's PIN id is not enough to steal
    the session it produces.
    """
    return _serializer.dumps({"pin": pin_id, "code": code})


def read_pin_cookie(cookie: str | None) -> tuple[int, str] | None:
    if not cookie:
        return None
    try:
        payload = _serializer.loads(cookie, max_age=PIN_MAX_AGE)
    except Exception:  # noqa: BLE001 - expired, tampered, or malformed
        return None
    if not isinstance(payload, dict) or "pin" not in payload:
        return None
    return int(payload["pin"]), str(payload.get("code", ""))


def issue_session(user_id: int) -> str:
    return _serializer.dumps({"uid": user_id})


def read_session(cookie: str | None) -> int | None:
    if not cookie:
        return None
    try:
        payload = _serializer.loads(cookie, max_age=SESSION_MAX_AGE)
    except BadSignature:
        return None
    except Exception:  # noqa: BLE001 - expired or malformed
        return None
    user_id = payload.get("uid") if isinstance(payload, dict) else None
    return int(user_id) if user_id is not None else None
