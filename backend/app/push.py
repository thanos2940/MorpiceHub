"""Web Push notifications for the installed app.

Implements the three standards a push service expects, using only the
`cryptography` package the hub already depends on:

- RFC 8292 (VAPID): each request carries a short-lived ES256 JWT signed with
  this server's key, so the push service knows who is sending.
- RFC 8291 (message encryption): the payload is encrypted to the browser's
  own key, so neither Apple nor Google can read it.
- RFC 8188 (`aes128gcm` content coding): the envelope around that ciphertext.

The VAPID key pair is generated on first use and kept in the data directory.
Nothing needs configuring; the browser learns the public half from /api/push/key.
Rotating it (deleting the file) invalidates every existing subscription.

iPhone only delivers pushes to a web app added to the Home Screen (iOS 16.4+).

Everything here is best-effort. A notification that cannot be delivered is
logged and dropped; it must never fail the request or poll that triggered it.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import time
from datetime import timedelta
from functools import lru_cache
from typing import Any
from urllib.parse import urlparse

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlmodel import Session, col, select

from app.config import settings
from app.db import engine, run_db
from app.integrations.base import (
    CircuitBreakerOpenError,
    ServiceMaintenanceError,
    _cap_timeout_to_remaining,
    build_timeout,
    effective_request_deadline,
    get_http_client,
    is_service_in_maintenance,
    scoped_request_deadline,
)
from app.models import PushSubscription, ReadyWatch, RequestAudit, Role, User, ensure_utc, utcnow
from app.resilience import OutageTracker, run_adaptive_poll_loop

log = logging.getLogger(__name__)

READY_POLL_MAX_BACKOFF_SECONDS = 600
_READY_INDEX_OUTAGE_KEY = "ready_library_index"
_READY_LOOP_OUTAGE_KEY = "ready_poll_loop"
_ready_outages = OutageTracker()
_last_ready_check_degraded: bool = False

KEY_FILE = "vapid_private_key.pem"
RECORD_SIZE = 4096
TTL_SECONDS = 24 * 3600
JWT_LIFETIME = 12 * 3600

# How far back a request is still worth watching for "it's on the server".
READY_WATCH_WINDOW = timedelta(days=30)
# How long to wait for OmniSub to generate Greek subtitles before falling back
# to a standard "Ready on Plex" notification.
_SUBTITLE_WAIT_GRACE = timedelta(minutes=15)


# --------------------------------------------------------------------------
# Encoding helpers
# --------------------------------------------------------------------------


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _point(public_key: ec.EllipticCurvePublicKey) -> bytes:
    """Uncompressed P-256 point: 0x04 || X || Y, 65 bytes."""
    return public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )


# --------------------------------------------------------------------------
# VAPID
# --------------------------------------------------------------------------


@lru_cache(maxsize=1)
def vapid_private_key() -> ec.EllipticCurvePrivateKey:
    path = settings.data_dir / KEY_FILE
    if path.exists():
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        if not isinstance(key, ec.EllipticCurvePrivateKey):
            raise RuntimeError(f"{path} does not hold an EC private key")
        return key

    key = ec.generate_private_key(ec.SECP256R1())
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    # Written owner-read-only: this key is what lets a sender reach every
    # subscribed phone.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(pem)
    log.info("Generated a new Web Push (VAPID) key at %s", path)
    return key


def public_key() -> str:
    """The application server key browsers subscribe with (base64url)."""
    return b64url(_point(vapid_private_key().public_key()))


def _subject() -> str:
    # Apple rejects pushes without a contact; an https URL or mailto both do.
    if settings.vapid_subject:
        return settings.vapid_subject
    if settings.public_url.startswith("https://"):
        return settings.public_url
    return "mailto:noreply@morpicehub.local"


def vapid_authorization(endpoint: str, now: float | None = None) -> str:
    """The `Authorization` header value for a push to `endpoint`."""
    parsed = urlparse(endpoint)
    claims = {
        "aud": f"{parsed.scheme}://{parsed.netloc}",
        "exp": int(now if now is not None else time.time()) + JWT_LIFETIME,
        "sub": _subject(),
    }
    header = {"typ": "JWT", "alg": "ES256"}
    signing_input = ".".join(
        b64url(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims)
    )
    der = vapid_private_key().sign(signing_input.encode("ascii"), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    return f"vapid t={signing_input}.{b64url(signature)}, k={public_key()}"


# --------------------------------------------------------------------------
# RFC 8291 encryption
# --------------------------------------------------------------------------


def _hkdf(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def encrypt(
    payload: bytes,
    p256dh: str,
    auth: str,
    *,
    salt: bytes | None = None,
    sender_key: ec.EllipticCurvePrivateKey | None = None,
) -> bytes:
    """Encrypt `payload` for one subscription, as an `aes128gcm` body.

    `salt` and `sender_key` are fresh random values per message; they are
    parameters only so tests can pin them.
    """
    ua_public_bytes = b64url_decode(p256dh)
    auth_secret = b64url_decode(auth)
    ua_public = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public_bytes)

    sender = sender_key or ec.generate_private_key(ec.SECP256R1())
    sender_public = _point(sender.public_key())
    salt = salt or os.urandom(16)

    shared = sender.exchange(ec.ECDH(), ua_public)
    ikm = _hkdf(auth_secret, shared, b"WebPush: info\x00" + ua_public_bytes + sender_public, 32)
    cek = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)

    # A single record: the payload, then the 0x02 "last record" delimiter.
    if len(payload) + 1 + 16 > RECORD_SIZE:
        raise ValueError("push payload too large for one record")
    ciphertext = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)

    header = salt + RECORD_SIZE.to_bytes(4, "big") + bytes([len(sender_public)]) + sender_public
    return header + ciphertext


# --------------------------------------------------------------------------
# Endpoint validation & delivery
# --------------------------------------------------------------------------

_ALLOWED_PUSH_HOSTS: frozenset[str] = frozenset(
    {
        "fcm.googleapis.com",
        "android.googleapis.com",
        "updates.push.services.mozilla.com",
        "web.push.apple.com",
    }
)
_ALLOWED_PUSH_SUFFIXES: tuple[str, ...] = (
    ".fcm.googleapis.com",
    ".push.services.mozilla.com",
    ".push.apple.com",
    ".notify.windows.com",
)
_TRANSIENT_STATUS_CODES: frozenset[int] = frozenset({429, 500, 502, 503, 504})
_DELIVERY_RETRY_DELAY = 1.0
_DELIVERY_ATTEMPT_TIMEOUT_SECONDS = 15.0
# Shared interactive deadline for POST /push/test across up to 2 attempts + retry
# delay. Kept strictly under frontend MULTI_HOP_MUTATION_TIMEOUT_MS (45s).
INTERACTIVE_TEST_DEADLINE_SECONDS = 25.0
_READY_RETRY_WINDOW = timedelta(hours=24)
_DELIVERY_CONCURRENCY = 8
_CHECK_CONCURRENCY = 6


def is_allowed_push_endpoint(endpoint: str) -> bool:
    """Only allow HTTPS endpoints hosted by standard browser Web Push providers."""
    parsed = urlparse((endpoint or "").strip())
    if parsed.scheme != "https" or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    host = parsed.hostname.lower().rstrip(".")
    if host in _ALLOWED_PUSH_HOSTS:
        return True
    return any(host.endswith(suffix) and len(host) > len(suffix) for suffix in _ALLOWED_PUSH_SUFFIXES)


def _retry_delay(response: httpx.Response | None) -> float:
    if response is not None:
        raw = response.headers.get("Retry-After")
        if raw:
            try:
                return min(5.0, max(0.0, float(raw)))
            except ValueError:
                pass
    return _DELIVERY_RETRY_DELAY


async def _deliver(
    subscription: PushSubscription,
    message: dict,
    *,
    deadline: float | None = None,
) -> tuple[int, str]:
    if not is_allowed_push_endpoint(subscription.endpoint):
        raise ValueError("push endpoint host is not in the allowed Web Push provider list")
    effective_deadline = effective_request_deadline(deadline)
    if effective_deadline is not None and effective_deadline - time.monotonic() <= 0:
        raise httpx.TimeoutException("push delivery deadline exceeded")
    body = encrypt(
        json.dumps(message, ensure_ascii=False).encode("utf-8"),
        subscription.p256dh,
        subscription.auth,
    )
    client = await get_http_client()
    headers = {
        "Authorization": vapid_authorization(subscription.endpoint),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": str(TTL_SECONDS),
        # High urgency wakes Android devices out of Doze mode and delivers
        # promptly via Apple APNs on iOS.
        "Urgency": "high",
    }
    base_timeout = build_timeout(_DELIVERY_ATTEMPT_TIMEOUT_SECONDS)
    for attempt in range(2):
        if effective_deadline is not None:
            remaining = effective_deadline - time.monotonic()
            if remaining <= 0:
                raise httpx.TimeoutException("push delivery deadline exceeded")
            attempt_timeout = _cap_timeout_to_remaining(base_timeout, remaining)
        else:
            attempt_timeout = base_timeout
        try:
            response = await client.post(
                subscription.endpoint,
                content=body,
                headers=headers,
                timeout=attempt_timeout,
                follow_redirects=False,
            )
        except (httpx.TransportError, httpx.TimeoutException):
            if attempt == 0:
                delay = _DELIVERY_RETRY_DELAY
                if effective_deadline is not None and effective_deadline - time.monotonic() <= delay:
                    raise
                await asyncio.sleep(delay)
                continue
            raise
        if response.status_code in _TRANSIENT_STATUS_CODES and attempt == 0:
            delay = _retry_delay(response)
            if effective_deadline is None or effective_deadline - time.monotonic() > delay:
                await asyncio.sleep(delay)
                continue
        detail = (response.text or "").strip()[:200] if response.status_code >= 400 else ""
        return response.status_code, detail
    raise RuntimeError("unreachable")


async def notify_user(
    user_id: int,
    title: str,
    body: str,
    url: str = "/",
    tag: str | None = None,
    *,
    subscriptions: list[PushSubscription] | None = None,
    deadline: float | None = None,
) -> int:
    """Send one notification to every device the user subscribed. Returns how
    many push services accepted it. Never raises."""
    message = {"title": title, "body": body, "url": url, "tag": tag}
    effective_deadline = effective_request_deadline(deadline)
    delivered = 0
    try:
        if subscriptions is None:

            def _load_subscriptions(session: Session) -> list[PushSubscription]:
                return list(
                    session.exec(
                        select(PushSubscription).where(PushSubscription.user_id == user_id)
                    ).all()
                )

            subscriptions = await run_db(
                _load_subscriptions,
                session_factory=lambda: Session(engine, expire_on_commit=False),
            )
        if not subscriptions:
            return 0

        sem = asyncio.Semaphore(_DELIVERY_CONCURRENCY)

        async def _send_one(
            subscription: PushSubscription,
        ) -> tuple[PushSubscription, int | None, str]:
            async with sem:
                if effective_deadline is not None and effective_deadline - time.monotonic() <= 0:
                    log.warning(
                        "Push to subscription %s skipped: delivery deadline exceeded",
                        subscription.id,
                    )
                    return subscription, None, ""
                try:
                    if deadline is not None:
                        remaining = max(0.0, effective_deadline - time.monotonic())
                        with scoped_request_deadline(remaining):
                            status_code, detail = await _deliver(subscription, message)
                    else:
                        status_code, detail = await _deliver(subscription, message)
                    return subscription, status_code, detail
                except Exception as exc:  # noqa: BLE001 - one bad device must not stop the rest
                    log.warning("Push to subscription %s failed: %s", subscription.id, exc)
                    return subscription, None, ""

        results = await asyncio.gather(*(_send_one(sub) for sub in subscriptions))

        delete_ids: list[int] = []
        succeeded_ids: list[int] = []
        for subscription, status_code, detail in results:
            if status_code is None:
                continue
            if status_code in (404, 410):
                # The browser unsubscribed or the app was deleted.
                if subscription.id is not None:
                    delete_ids.append(subscription.id)
            elif status_code >= 400:
                log.warning(
                    "Push service refused subscription %s with HTTP %s%s",
                    subscription.id,
                    status_code,
                    f" ({detail})" if detail else "",
                )
            else:
                if subscription.id is not None:
                    succeeded_ids.append(subscription.id)
                delivered += 1

        if delete_ids or succeeded_ids:
            now = utcnow()

            def _update_subscriptions(session: Session) -> None:
                if delete_ids:
                    to_delete = session.exec(
                        select(PushSubscription).where(col(PushSubscription.id).in_(delete_ids))
                    ).all()
                    for sub in to_delete:
                        session.delete(sub)
                if succeeded_ids:
                    to_update = session.exec(
                        select(PushSubscription).where(col(PushSubscription.id).in_(succeeded_ids))
                    ).all()
                    for sub in to_update:
                        sub.last_success_at = now
                        session.add(sub)
                session.commit()

            await run_db(
                _update_subscriptions,
                session_factory=lambda: Session(engine, expire_on_commit=False),
            )
    except Exception:  # notifications are best-effort
        log.exception("Could not send notifications to user %s", user_id)
    return delivered


# --------------------------------------------------------------------------
# What gets said, in the user's language
# --------------------------------------------------------------------------

_COPY = {
    "el": {
        "ready_title": "Είναι έτοιμο για προβολή",
        "ready_body": "Το «{title}» είναι πλέον διαθέσιμο στο Plex.",
        "ready_subs_title": "Είναι έτοιμο με ελληνικούς υπότιτλους",
        "ready_subs_body": "Το «{title}» μπήκε στο Plex μαζί με ελληνικούς υπότιτλους.",
        "subs_title": "Οι ελληνικοί υπότιτλοι είναι έτοιμοι",
        "subs_body": "{title}{scope}: εμφανίζονται πλέον στο Plex.",
        "subs_redo_title": "Οι νέοι ελληνικοί υπότιτλοι είναι έτοιμοι",
        "subs_redo_body": "{title}{scope}: αν βλέπεις ακόμα τους παλιούς, διάλεξε ξανά «Ελληνικά» στο μενού υποτίτλων.",
        "subs_partial_title": "Μέρος των υποτίτλων είναι έτοιμο",
        "subs_partial_body": "{title}{scope}: {done} από {total} είναι στο Plex. Για τους υπόλοιπους δες τους «Υπότιτλους».",
        "subs_failed_title": "Οι υπότιτλοι δεν έγιναν",
        "subs_failed_body": "{title}{scope}: δες τον λόγο στους «Υπότιτλους».",
        "subs_progress_title": "Οι υπότιτλοι προχωράνε",
        "subs_progress_body": "{title}{scope}: {done} από {total} έτοιμοι. Οι υπόλοιποι συνεχίζουν μόλις ανανεωθεί το ημερήσιο όριο.",
        # Phrased around the accusative ("στον …", "από τον …"): the owner's
        # display name is configured in that form (e.g. "Θάνο").
        "ack_title": "Η αναφορά σου έφτασε στον {owner}",
        "ack_body": "Την είδε και θα σε ενημερώσει.",
        "resolved_title": "Η αναφορά σου λύθηκε",
        "resolved_body": "Το πρόβλημα σημειώθηκε ως λυμένο από τον {owner}.",
        "reply_title": "Απάντηση από τον {owner}",
        "test_title": "Οι ειδοποιήσεις λειτουργούν",
        "test_body": "Θα σε ενημερώνουμε όταν κάτι που ζήτησες είναι έτοιμο.",
        "dl_stuck_title": "Πρόβλημα με λήψη",
        "dl_stuck_body": "Το «{title}» κόλλησε: {reason_text}",
        "leaving_soon_title": "Αφαιρείται σύντομα από το Plex",
        "leaving_soon_body_today": "Το «{title}» διαγράφεται σήμερα από τον server — σώσε το αν θέλεις να μείνει.",
        "leaving_soon_body_one": "Το «{title}» διαγράφεται σε 1 ημέρα από τον server — σώσε το αν θέλεις να μείνει.",
        "leaving_soon_body": "Το «{title}» διαγράφεται σε {days} ημέρες από τον server — σώσε το αν θέλεις να μείνει.",
        "quality_coach_title": "Βελτίωσε την ποιότητα στο Plex",
        "quality_coach_body_cap": "Είδαμε ότι το Plex ρίχνει την ανάλυση σε 720p/χαμηλό bitrate. Πάτα εδώ για τον σύντομο οδηγό ώστε να παίζεις σε Original ποιότητα.",
        "quality_coach_body_sub": "Είδαμε ότι το Plex «καίει» τους υπότιτλους στην εικόνα. Πάτα εδώ για τη ρύθμιση (Only Image Formats) που κόβει το buffering.",
        "admin_stuck_downloads_title": "Κολλημένες λήψεις χρειάζονται έλεγχο ({count})",
        "admin_pending_approvals_title": "Αιτήματα σε αναμονή έγκρισης ({count})",
        "admin_escalation_title": "Νέα αναφορά από {username}",
    },
    "en": {
        "ready_title": "Ready to watch",
        "ready_body": "“{title}” is now available on Plex.",
        "ready_subs_title": "Ready with Greek subtitles",
        "ready_subs_body": "“{title}” is now on Plex with Greek subtitles ready.",
        "subs_title": "Greek subtitles are ready",
        "subs_body": "{title}{scope}: they now show up in Plex.",
        "subs_redo_title": "The new Greek subtitles are ready",
        "subs_redo_body": "{title}{scope}: if you still see the old ones, pick “Greek” again in the subtitle menu.",
        "subs_partial_title": "Some of the subtitles are ready",
        "subs_partial_body": "{title}{scope}: {done} of {total} are in Plex. See Subtitles for the rest.",
        "subs_failed_title": "The subtitles could not be made",
        "subs_failed_body": "{title}{scope}: see Subtitles for why.",
        "subs_progress_title": "Your subtitles are on their way",
        "subs_progress_body": "{title}{scope}: {done} of {total} ready. The rest continue once the daily limit resets.",
        "ack_title": "{owner} has seen your report",
        "ack_body": "They are looking into it and will let you know.",
        "resolved_title": "Your report is resolved",
        "resolved_body": "{owner} marked the problem as fixed.",
        "reply_title": "Reply from {owner}",
        "test_title": "Notifications are working",
        "test_body": "You'll hear from us when something you asked for is ready.",
        "dl_stuck_title": "Download issue",
        "dl_stuck_body": "“{title}” is stuck: {reason_text}",
        "leaving_soon_title": "Leaving Plex soon",
        "leaving_soon_body_today": "“{title}” is leaving Plex today — rescue it if you still want to keep it.",
        "leaving_soon_body_one": "“{title}” is leaving Plex in 1 day — rescue it if you still want to keep it.",
        "leaving_soon_body": "“{title}” is leaving Plex in {days} days — rescue it if you still want to keep it.",
        "quality_coach_title": "Get better Plex playback quality",
        "quality_coach_body_cap": "We noticed Plex has been downscaling your streams to 720p. Tap for a 30-second guide to switch to Original / Maximum quality.",
        "quality_coach_body_sub": "We noticed Plex has been burning text subtitles into your video. Tap for the quick setting (Only Image Formats) for smoother playback.",
        "admin_stuck_downloads_title": "Stuck download(s) need attention ({count})",
        "admin_pending_approvals_title": "Pending approval(s) ({count})",
        "admin_escalation_title": "New issue report from {username}",
    },
}

_STUCK_REASONS: dict[str, dict[str, str]] = {
    "el": {
        "no_space": "Δεν υπάρχει αρκετός χώρος στον server — ενημέρωσε τον {owner}.",
        "import_failed": "Το αρχείο κατέβηκε, αλλά απέτυχε η εισαγωγή στη βιβλιοθήκη.",
        "import_stuck": "Το αρχείο περιμένει πολλή ώρα να μπει στη βιβλιοθήκη.",
        "permissions": "Υπάρχει θέμα δικαιωμάτων στον server — ενημέρωσε τον {owner}.",
        "no_seeds": "Δεν υπάρχουν διαθέσιμοι διαμοιραστές (seeds) αυτή τη στιγμή.",
        "stalled": "Η λήψη έχει κολλήσει χωρίς ταχύτητα.",
        "no_metadata": "Δεν μπόρεσε να ξεκινήσει η λήψη (λείπουν πληροφορίες αρχείου).",
        "download_error": "Παρουσιάστηκε σφάλμα κατά τη λήψη.",
        "client_offline": "Η εφαρμογή λήψεων είναι προσωρινά εκτός σύνδεσης.",
        "paused": "Η λήψη είναι σε παύση.",
        "unknown": "Η λήψη κόλλησε και χρειάζεται έλεγχο από τον {owner}.",
    },
    "en": {
        "no_space": "The server ran out of disk space — let {owner} know.",
        "import_failed": "Finished downloading, but importing into the library failed.",
        "import_stuck": "Finished downloading and is waiting to be imported.",
        "permissions": "Server permissions blocked import — let {owner} know.",
        "no_seeds": "No seeders are currently available for this release.",
        "stalled": "The download stalled with no incoming data.",
        "no_metadata": "Could not fetch torrent metadata to start downloading.",
        "download_error": "The download client reported an error.",
        "client_offline": "The download client is currently offline.",
        "paused": "This download is currently paused.",
        "unknown": "This download appears stuck and needs {owner} to check it.",
    },
}


def _slug_tag(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return slug[:36] or "item"


def _copy_for_locale(locale: str | None) -> dict[str, str]:
    resolved = locale or settings.default_locale
    return _COPY.get(resolved, _COPY.get(settings.default_locale, _COPY["el"]))


def _copy(session: Session, user_id: int) -> dict[str, str]:
    user = session.get(User, user_id)
    return _copy_for_locale(user.locale if user else None)


def _fmt(text: str, **values: Any) -> str:
    values.setdefault("owner", settings.owner_display_name)
    return text.format(**values)


def _has_subscriptions(session: Session, user_id: int) -> bool:
    return (
        session.exec(
            select(PushSubscription.id).where(PushSubscription.user_id == user_id)
        ).first()
        is not None
    )


def has_subscriptions(user_id: int) -> bool:
    with Session(engine) as session:
        return _has_subscriptions(session, user_id)


async def notify_test(user_id: int) -> int:
    copy = await run_db(
        lambda session: _copy(session, user_id),
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )
    with scoped_request_deadline(INTERACTIVE_TEST_DEADLINE_SECONDS):
        return await notify_user(
            user_id,
            copy["test_title"],
            copy["test_body"],
            "/account",
            "test",
        )


def locale_of(user_id: int) -> str:
    with Session(engine) as session:
        user = session.get(User, user_id)
        return (user.locale if user else None) or settings.default_locale


async def notify_subtitles(
    user_id: int,
    kind: str,
    title: str,
    scope: str,
    request_id: int,
    *,
    done: int = 0,
    total: int = 0,
    locale: str | None = None,
    subscriptions: list[PushSubscription] | None = None,
) -> None:
    """One subtitle notification. `kind`: completed | redo | partial | failed | progress.

    `scope` is already localised (" (σεζόν 2)", " (S01E03)", "") — see
    subtitles.push_scope. The tag is per request (or batch), so a later message
    about the same request replaces the earlier one on the device.
    """
    key = {"completed": "subs", "redo": "subs_redo", "partial": "subs_partial",
           "failed": "subs_failed", "progress": "subs_progress"}.get(kind)
    if key is None:
        return
    if subscriptions is not None:
        if not subscriptions:
            return
        if locale is not None:
            copy = _copy_for_locale(locale)
        else:
            copy = await run_db(
                lambda session: _copy(session, user_id),
                session_factory=lambda: Session(engine, expire_on_commit=False),
            )
    else:
        def _load_subtitle_copy(session: Session) -> dict[str, str] | None:
            if not _has_subscriptions(session, user_id):
                return None
            return _copy_for_locale(locale) if locale is not None else _copy(session, user_id)

        copy = await run_db(
            _load_subtitle_copy,
            session_factory=lambda: Session(engine, expire_on_commit=False),
        )
        if copy is None:
            return
    title_key = f"{key}_title" if f"{key}_title" in copy else "subs_title"
    body = _fmt(copy[f"{key}_body"], title=title, scope=scope, done=str(done), total=str(total))
    await notify_user(
        user_id,
        copy[title_key],
        body,
        "/subtitles",
        f"subs-{request_id}",
        subscriptions=subscriptions,
    )


_default_locale_of = locale_of
_default_notify_subtitles = notify_subtitles


async def notify_escalation(
    user_id: int,
    status: str,
    escalation_id: int,
    reply: str | None = None,
) -> None:
    clean_reply = (reply or "").strip()
    if not clean_reply and status not in {"acknowledged", "resolved"}:
        return

    def _load_escalation_copy(session: Session) -> dict[str, str] | None:
        if not _has_subscriptions(session, user_id):
            return None
        return _copy(session, user_id)

    copy = await run_db(
        _load_escalation_copy,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )
    if copy is None:
        return
    if clean_reply:
        await notify_user(
            user_id,
            _fmt(copy["reply_title"]),
            clean_reply[:240],
            "/",
            f"escalation-{escalation_id}",
        )
        return
    key = "ack" if status == "acknowledged" else "resolved"
    await notify_user(
        user_id,
        _fmt(copy[f"{key}_title"]),
        _fmt(copy[f"{key}_body"]),
        "/",
        f"escalation-{escalation_id}",
    )


async def notify_admins(
    title: str = "",
    body: str = "",
    url: str = "/admin",
    tag: str = "admin-alert",
    *,
    template_key: str | None = None,
    template_args: dict[str, Any] | None = None,
    **fmt_kwargs: Any,
) -> int:
    """Send a Web Push notification to all admin users. Best-effort, never raises.

    When ``template_key`` is supplied, resolves ``f"{template_key}_title"`` (or
    ``template_key`` directly) and optional ``f"{template_key}_body"`` in each
    admin's stored ``User.locale`` (falling back to ``settings.default_locale``).
    Raw ``title`` and ``body`` remain supported for backward compatibility.
    """
    delivered = 0
    try:
        fmt_values: dict[str, Any] = {**(template_args or {}), **fmt_kwargs}
        def _load_admin_rows(session: Session) -> list[tuple[int | None, str | None]]:
            return list(
                session.exec(
                    select(User.id, User.locale).where(User.role == Role.ADMIN)
                ).all()
            )

        admin_rows = await run_db(
            _load_admin_rows,
            session_factory=lambda: Session(engine, expire_on_commit=False),
        )
        payloads: list[tuple[int, str, str]] = []
        for admin_id, admin_locale in admin_rows:
            if admin_id is None:
                continue
            if template_key:
                copy = _copy_for_locale(admin_locale)
                title_tpl = copy.get(f"{template_key}_title") or copy.get(template_key)
                resolved_title = (
                    _fmt(title_tpl, **fmt_values) if title_tpl is not None else title
                )
                if body:
                    resolved_body = body
                else:
                    body_tpl = copy.get(f"{template_key}_body")
                    resolved_body = (
                        _fmt(body_tpl, **fmt_values) if body_tpl is not None else ""
                    )
            else:
                resolved_title = title
                resolved_body = body
            payloads.append((admin_id, resolved_title, resolved_body))
        if payloads:
            notify_sem = asyncio.Semaphore(_CHECK_CONCURRENCY)

            async def _deliver_admin(
                admin_id: int, resolved_title: str, resolved_body: str
            ) -> int:
                async with notify_sem:
                    return await notify_user(
                        admin_id, resolved_title, resolved_body, url, tag
                    )

            results = await asyncio.gather(
                *(
                    _deliver_admin(admin_id, resolved_title, resolved_body)
                    for admin_id, resolved_title, resolved_body in payloads
                ),
                return_exceptions=True,
            )
            for (admin_id, _resolved_title, _resolved_body), res in zip(
                payloads, results, strict=True
            ):
                if isinstance(res, Exception):
                    log.warning("Could not notify admin %s: %s", admin_id, res)
                else:
                    delivered += int(res)
    except Exception:  # best-effort notifications
        log.exception("Could not notify admins")
    return delivered


async def notify_user_stuck_download(
    user_id: int,
    title: str,
    reason: str,
    locale: str | None = None,
) -> int:
    """Notify a user via Web Push when one of their tracked downloads becomes stuck."""
    try:
        if locale is None:
            def _load_user_locale(session: Session) -> str:
                user = session.get(User, user_id)
                return (user.locale if user else None) or settings.default_locale

            resolved_locale = await run_db(
                _load_user_locale,
                session_factory=lambda: Session(engine, expire_on_commit=False),
            )
        else:
            resolved_locale = locale or settings.default_locale
        copy = _copy_for_locale(resolved_locale)
        reason_map = _STUCK_REASONS.get(
            resolved_locale,
            _STUCK_REASONS.get(settings.default_locale, _STUCK_REASONS["el"]),
        )
        reason_tpl = reason_map.get(reason)
        reason_text = _fmt(reason_tpl) if reason_tpl else (reason or _fmt(reason_map["unknown"]))
        body = _fmt(copy["dl_stuck_body"], title=title, reason_text=reason_text)
        return await notify_user(
            user_id,
            copy["dl_stuck_title"],
            body,
            "/requests",
            f"stuck-{user_id}-{_slug_tag(title)}",
        )
    except Exception:
        log.exception("Could not send stuck download push to user %s", user_id)
        return 0


async def notify_user_leaving_soon(
    user_id: int,
    title: str,
    days_left: int,
) -> int:
    """Notify a user via Web Push when a requested/watchlisted item is leaving Plex soon."""
    try:
        copy = await run_db(
            lambda session: _copy(session, user_id),
            session_factory=lambda: Session(engine, expire_on_commit=False),
        )
        days = max(0, int(days_left))
        if days <= 0:
            body = _fmt(copy["leaving_soon_body_today"], title=title)
        elif days == 1:
            body = _fmt(copy["leaving_soon_body_one"], title=title)
        else:
            body = _fmt(copy["leaving_soon_body"], title=title, days=str(days))
        return await notify_user(
            user_id,
            copy["leaving_soon_title"],
            body,
            "/requests",
            f"leaving-{user_id}-{_slug_tag(title)}",
        )
    except Exception:
        log.exception("Could not send leaving-soon push to user %s", user_id)
        return 0


async def notify_user_quality_coach(
    user_id: int,
    reason: str = "cap",
) -> int:
    """Send a friendly, one-time playback quality optimization tip linking to /guides/playback-quality."""
    try:
        copy = await run_db(
            lambda session: _copy(session, user_id),
            session_factory=lambda: Session(engine, expire_on_commit=False),
        )
        body_key = "quality_coach_body_sub" if reason == "subtitle_burn" else "quality_coach_body_cap"
        return await notify_user(
            user_id,
            copy["quality_coach_title"],
            copy[body_key],
            "/guides/playback-quality",
            "quality-coach",
        )
    except Exception:
        log.exception("Could not send quality coach push to user %s", user_id)
        return 0


async def _has_greek_subtitles(audit: RequestAudit, index: Any) -> bool:
    """Best-effort check whether Greek subtitles exist in OmniSub for a newly landed item."""
    from app.integrations.omnisub import omnisub

    if not omnisub.configured:
        return False

    parsed_year: int | None = None
    if audit.detail:
        try:
            detail_data = json.loads(audit.detail)
            if isinstance(detail_data, dict):
                parsed_year = detail_data.get("year")
        except Exception:
            pass

    meta = (
        index.get_metadata(title=audit.title, year=parsed_year, media_type=audit.media_type)
        if index is not None and hasattr(index, "get_metadata")
        else {}
    )
    query: dict[str, Any] = {
        "media_type": "movie" if audit.media_type == "movie" else "series",
        "title": audit.title,
        "year": parsed_year,
        "tmdb_id": meta.get("tmdb_id"),
        "tvdb_id": meta.get("tvdb_id"),
    }
    try:
        res = await omnisub.lookup(query)
    except Exception as exc:  # noqa: BLE001 - best-effort check
        log.debug("Ready watcher: OmniSub lookup skipped for %r: %s", audit.title, exc)
        return False

    episodes = (res or {}).get("episodes") or []
    if episodes:
        has_avail = any(e.get("state") == "available" for e in episodes)
        still_missing = any(
            e.get("state") in {"requestable", "in_progress", "queued", "extracting", "translating"}
            for e in episodes
        )
        return has_avail and not still_missing

    seasons = (res or {}).get("seasons") or []
    if not seasons:
        return False
    return any(
        isinstance(s, dict)
        and int(s.get("downloaded") or 0) > 0
        and int(s.get("with_subtitle") or 0) > 0
        for s in seasons
    )


# --------------------------------------------------------------------------
# "It's on the server" watcher
# --------------------------------------------------------------------------


def _parse_audit_detail(
    detail: str | None,
) -> tuple[int | None, int | None, int | None, int | None]:
    """Extract optional (year, season, tmdb_id, tvdb_id) from RequestAudit.detail JSON."""
    if not detail:
        return None, None, None, None
    try:
        detail_data = json.loads(detail)
    except (ValueError, TypeError):
        return None, None, None, None
    if not isinstance(detail_data, dict):
        return None, None, None, None
    return (
        detail_data.get("year"),
        detail_data.get("season"),
        detail_data.get("tmdb_id"),
        detail_data.get("tvdb_id"),
    )


def _is_answered_by_index(
    index: Any,
    audit: RequestAudit,
    year: int | None,
    season: int | None,
    tmdb_id: int | None,
    tvdb_id: int | None,
) -> bool:
    """Return True when the *arr index already answers completeness without needing Plex."""
    if index is None:
        return False
    if hasattr(index, "is_complete"):
        if index.is_complete(
            audit.title,
            year,
            audit.media_type,
            season=season,
            tmdb_id=tmdb_id,
            tvdb_id=tvdb_id,
        ):
            return True
        is_show = (audit.media_type or "").strip().lower() in {"show", "series"}
        if (
            is_show
            and hasattr(index, "in_library")
            and index.in_library(
                audit.title,
                year,
                "show",
                tmdb_id=tmdb_id,
                tvdb_id=tvdb_id,
            )
        ):
            return True
        return False
    if hasattr(index, "has"):
        if tmdb_id is not None or tvdb_id is not None:
            return bool(
                index.has(
                    audit.title,
                    year,
                    audit.media_type,
                    tmdb_id=tmdb_id,
                    tvdb_id=tvdb_id,
                )
            )
        return bool(index.has(audit.title, year, audit.media_type))
    return False


async def check_ready_once() -> int:
    """Notify for requests that have become available since the last look.

    Only a *transition* notifies. The first time a request is seen it is only
    recorded — as "waiting" if it is not on the server yet, or "skipped" if it
    already is — so switching notifications on never replays old requests.
    Returns how many notifications went out.
    """
    global _last_ready_check_degraded
    _last_ready_check_degraded = False

    # Imported here: the requests router imports half the app, and this
    # module is imported by some of that half.
    from app.integrations.omnisub import omnisub
    from app.routers.requests import (
        build_availability_index,
        is_media_complete_on_server,
        warm_plex_lookups,
    )

    now = utcnow()
    cutoff = now - READY_WATCH_WINDOW

    # Phase 1: short read session on worker thread — load everything needed,
    # then close before I/O.
    def _load_ready_candidates(
        session: Session,
    ) -> tuple[list[RequestAudit], dict[int, ReadyWatch], dict[int, str | None]] | None:
        user_ids = set(session.exec(select(PushSubscription.user_id)).all())
        if not user_ids:
            return None

        audits = list(
            session.exec(
                select(RequestAudit).where(
                    col(RequestAudit.user_id).in_(user_ids),
                    # The Requests page marks rows "completed" when it sees the
                    # file; one it had seen as "waiting" still deserves the push.
                    col(RequestAudit.result).in_(["submitted", "approved", "completed"]),
                    col(RequestAudit.created_at) >= cutoff,
                )
            ).all()
        )
        if not audits:
            return None

        audit_ids = [a.id for a in audits if a.id is not None]
        loaded_watches = {
            w.audit_id: w
            for w in session.exec(
                select(ReadyWatch).where(col(ReadyWatch.audit_id).in_(audit_ids))
            ).all()
        }
        loaded_pending = [
            a
            for a in audits
            if a.id is not None
            and (
                (a.id not in loaded_watches and a.result != "completed")
                or (a.id in loaded_watches and loaded_watches[a.id].state == "waiting")
            )
        ]
        if not loaded_pending:
            return None

        pending_user_ids = {a.user_id for a in loaded_pending}
        loaded_locales: dict[int, str | None] = {
            u.id: u.locale
            for u in session.exec(
                select(User).where(col(User.id).in_(pending_user_ids))
            ).all()
            if u.id is not None
        }
        return loaded_pending, loaded_watches, loaded_locales

    loaded = await run_db(
        _load_ready_candidates,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )
    if loaded is None:
        return 0
    pending, watches, user_locales = loaded

    # Phase 2: external I/O (zero open SQLite sessions).
    try:
        index = await build_availability_index()
    except ServiceMaintenanceError:
        log.debug("Ready watcher: library index skipped (maintenance mode)")
        return 0
    except CircuitBreakerOpenError as exc:
        _last_ready_check_degraded = True
        log.debug("Ready watcher: library index skipped (circuit breaker open): %s", exc)
        return 0
    except Exception as exc:  # noqa: BLE001 - try again next round
        _last_ready_check_degraded = True
        _ready_outages.record_failure(
            _READY_INDEX_OUTAGE_KEY,
            log,
            "Ready watcher: library index unavailable (%s)",
            exc,
            repeat_message="Ready watcher: library index still unavailable (%s)",
        )
        return 0
    _ready_outages.record_recovery(
        _READY_INDEX_OUTAGE_KEY,
        log,
        "Ready watcher: library index recovered",
    )

    parsed_meta: dict[int, tuple[int | None, int | None, int | None, int | None]] = {
        a.id: _parse_audit_detail(a.detail)
        for a in pending
        if a.id is not None
    }

    titles_to_warm = [
        a.title
        for a in pending
        if a.result != "completed"
        and a.title
        and not _is_answered_by_index(
            index,
            a,
            *(parsed_meta.get(a.id, (None, None, None, None)) if a.id is not None else (None, None, None, None)),
        )
    ]
    if titles_to_warm:
        try:
            await warm_plex_lookups(titles_to_warm)
        except Exception as exc:  # noqa: BLE001 - inline check will retry
            log.debug("Ready watcher: warm_plex_lookups failed (%s)", exc)

    check_sem = asyncio.Semaphore(_CHECK_CONCURRENCY)

    async def _check_available(audit: RequestAudit) -> tuple[RequestAudit, bool | None]:
        if audit.result == "completed":
            return audit, True
        year, season, tmdb_id, tvdb_id = (
            parsed_meta.get(audit.id, (None, None, None, None))
            if audit.id is not None
            else (None, None, None, None)
        )
        async with check_sem:
            try:
                avail = await is_media_complete_on_server(
                    audit.title,
                    year,
                    audit.media_type,
                    index=index,
                    season=season,
                    tmdb_id=tmdb_id,
                    tvdb_id=tvdb_id,
                )
                return audit, bool(avail)
            except ServiceMaintenanceError:
                log.debug("Ready watcher: skipped %r (maintenance mode)", audit.title)
                return audit, None
            except CircuitBreakerOpenError as exc:
                log.debug("Ready watcher: skipped %r (circuit breaker open): %s", audit.title, exc)
                return audit, None
            except Exception as exc:  # noqa: BLE001
                log.info("Ready watcher: could not check %r: %s", audit.title, exc)
                return audit, None

    availability_results = await asyncio.gather(*(_check_available(a) for a in pending))

    new_watches: list[tuple[int, str]] = []
    watch_updates: dict[int, dict[str, Any]] = {}
    available_waiting: list[tuple[RequestAudit, Any]] = []

    for audit, available in availability_results:
        if available is None or audit.id is None:
            continue
        watch = watches.get(audit.id)
        if watch is None:
            new_watches.append((audit.id, "skipped" if available else "waiting"))
            continue
        if not available:
            watch_updates[audit.id] = {"checked_at": now}
            continue
        available_since = (
            ensure_utc(watch.available_since) if watch.available_since is not None else now
        )
        available_waiting.append((audit, available_since))

    to_notify: list[tuple[RequestAudit, Any, bool]] = []
    if available_waiting:
        if omnisub.configured and not is_service_in_maintenance("omnisub"):
            sub_sem = asyncio.Semaphore(_CHECK_CONCURRENCY)

            async def _check_subs(
                audit: RequestAudit, available_since: Any
            ) -> tuple[RequestAudit, Any, bool | None]:
                async with sub_sem:
                    try:
                        has_subs = await _has_greek_subtitles(audit, index)
                        return audit, available_since, bool(has_subs)
                    except ServiceMaintenanceError:
                        return audit, available_since, None
                    except Exception as exc:  # noqa: BLE001 - isolate per item
                        log.info(
                            "Ready watcher: subtitle check failed for %r: %s",
                            audit.title,
                            exc,
                        )
                        return audit, available_since, None

            sub_results = await asyncio.gather(
                *(_check_subs(audit, avail_since) for audit, avail_since in available_waiting)
            )
            for audit, available_since, has_subs in sub_results:
                if has_subs is None or audit.id is None:
                    continue
                if not has_subs and (now - available_since) < _SUBTITLE_WAIT_GRACE:
                    watch_updates[audit.id] = {
                        "checked_at": now,
                        "available_since": available_since,
                    }
                    continue
                to_notify.append((audit, available_since, has_subs))
        else:
            to_notify = [
                (audit, available_since, False)
                for audit, available_since in available_waiting
            ]

    sent = 0
    if to_notify:
        notify_sem = asyncio.Semaphore(_CHECK_CONCURRENCY)

        async def _deliver_ready(
            audit: RequestAudit, available_since: Any, has_subs: bool
        ) -> tuple[RequestAudit, Any, int | None]:
            copy = _copy_for_locale(user_locales.get(audit.user_id))
            title_key = "ready_subs_title" if has_subs else "ready_title"
            body_key = "ready_subs_body" if has_subs else "ready_body"
            async with notify_sem:
                try:
                    delivered = await notify_user(
                        audit.user_id,
                        copy[title_key],
                        _fmt(copy[body_key], title=audit.title),
                        "/requests",
                        f"ready-{audit.id}",
                    )
                    return audit, available_since, delivered
                except Exception as exc:  # noqa: BLE001 - isolate per item
                    log.info(
                        "Ready watcher: notification failed for %r: %s",
                        audit.title,
                        exc,
                    )
                    return audit, available_since, None

        delivery_results = await asyncio.gather(
            *(
                _deliver_ready(audit, avail_since, has_subs)
                for audit, avail_since, has_subs in to_notify
            )
        )
        for audit, available_since, delivered in delivery_results:
            if delivered is None or audit.id is None:
                continue
            sent += 1 if delivered else 0
            watch_updates[audit.id] = {
                "checked_at": now,
                "available_since": available_since,
                "notified": True,
                "delivered": delivered,
                "user_id": audit.user_id,
                "check_subs": (
                    delivered == 0 and (now - available_since) < _READY_RETRY_WINDOW
                ),
            }

    # Phase 3: short write session on worker thread — batch all inserts and updates in one commit.
    if new_watches or watch_updates:
        def _persist_ready_watches(session: Session) -> None:
            if new_watches:
                new_ids = [audit_id for audit_id, _ in new_watches]
                existing_audit_ids = set(
                    session.exec(
                        select(RequestAudit.id).where(col(RequestAudit.id).in_(new_ids))
                    ).all()
                )
                existing_watch_ids = set(
                    session.exec(
                        select(ReadyWatch.audit_id).where(col(ReadyWatch.audit_id).in_(new_ids))
                    ).all()
                )
                for audit_id, state in new_watches:
                    if audit_id not in existing_audit_ids or audit_id in existing_watch_ids:
                        continue
                    session.add(
                        ReadyWatch(
                            audit_id=audit_id,
                            state=state,
                            checked_at=now,
                        )
                    )

            if watch_updates:
                check_sub_user_ids = {
                    upd["user_id"]
                    for upd in watch_updates.values()
                    if upd.get("check_subs")
                }
                active_sub_user_ids: set[int] = set()
                if check_sub_user_ids:
                    active_sub_user_ids = set(
                        session.exec(
                            select(PushSubscription.user_id).where(
                                col(PushSubscription.user_id).in_(check_sub_user_ids)
                            )
                        ).all()
                    )

                db_watches = {
                    w.audit_id: w
                    for w in session.exec(
                        select(ReadyWatch).where(
                            col(ReadyWatch.audit_id).in_(list(watch_updates))
                        )
                    ).all()
                }
                for audit_id, upd in watch_updates.items():
                    watch = db_watches.get(audit_id)
                    if watch is None:
                        continue
                    watch.checked_at = upd["checked_at"]
                    if "available_since" in upd and watch.available_since is None:
                        watch.available_since = upd["available_since"]
                    if upd.get("notified"):
                        delivered = upd["delivered"]
                        avail_since = upd["available_since"]
                        user_id = upd["user_id"]
                        if (
                            delivered > 0
                            or (now - ensure_utc(avail_since)) >= _READY_RETRY_WINDOW
                            or user_id not in active_sub_user_ids
                        ):
                            watch.state = "sent"
                            watch.notified_at = now
                    session.add(watch)

            session.commit()

        await run_db(
            _persist_ready_watches,
            session_factory=lambda: Session(engine, expire_on_commit=False),
        )

    return sent


async def ready_poll_loop() -> None:
    """Background watcher. Idle (one query per interval) until someone subscribes."""
    await run_adaptive_poll_loop(
        tick=lambda: check_ready_once(),
        get_base_interval=lambda: max(60, settings.push_ready_poll_interval),
        max_backoff_seconds=READY_POLL_MAX_BACKOFF_SECONDS,
        outages=_ready_outages,
        outage_key=_READY_LOOP_OUTAGE_KEY,
        logger=log,
        is_degraded=lambda: _last_ready_check_degraded,
        failure_message="Ready-notification poll failed: %s",
        repeat_failure_message="Ready-notification poll still failing: %s",
        recovery_message="Ready-notification poll recovered",
    )
