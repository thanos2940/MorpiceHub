"""Plex user invitations and bilingual onboarding welcome emails."""

from __future__ import annotations

import asyncio
import json
import logging
import smtplib
import sqlite3
import time
import xml.etree.ElementTree as ET
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any

import httpx

from app.auth.plex_oauth import plex_tv
from app.config import settings
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    build_timeout,
    format_transport_error,
    is_service_in_maintenance,
)
from app.integrations.plex import PLEX_TV, plex_client_headers
from app.redaction import redact_secrets

log = logging.getLogger(__name__)

TAUTULLI_DB = Path(r"C:\Users\thano\AppData\Local\Tautulli\tautulli.db")
WELCOME_HTML = Path(r"C:\ServerTools\Tautulli\welcome.html")
WELCOME_SUBJECTS: dict[str, str] = {
    "el": "Καλώς ήρθες στο MorpicePlex!",
    "en": "Welcome to MorpicePlex!",
}
WELCOME_PLAIN: dict[str, str] = {
    "el": (
        "Καλώς ήρθες στο MorpicePlex!\n\n"
        "Μερικά γρήγορα βήματα για την καλύτερη εμπειρία:\n"
        "1. Καρφίτσωσε τις βιβλιοθήκες (Ταινίες & Σειρές) στην αρχική οθόνη του Plex: "
        "https://morpice.ddns.net/hub/guides/pin-libraries\n"
        "2. Βάλε την ποιότητα Remote Streaming σε Original / Maximum και Burn Subtitles σε Only Image Formats: "
        "https://morpice.ddns.net/hub/guides/playback-quality\n"
        "3. Μπες στο MorpiceHub (https://morpice.ddns.net/hub) για αιτήματα ταινιών/σειρών, ελληνικούς υπότιτλους "
        "και εγκατάσταση στην Αρχική Οθόνη (PWA) με ειδοποιήσεις Push.\n"
    ),
    "en": (
        "Welcome to MorpicePlex!\n\n"
        "A few quick steps for the best viewing experience:\n"
        "1. Pin the Movies & TV Shows libraries to your Plex home screen: "
        "https://morpice.ddns.net/hub/guides/pin-libraries\n"
        "2. Set Remote Streaming quality to Original / Maximum and Burn Subtitles to Only Image Formats: "
        "https://morpice.ddns.net/hub/guides/playback-quality\n"
        "3. Open MorpiceHub (https://morpice.ddns.net/hub) to request movies/shows, generate Greek subtitles, "
        "and install the app to your Home Screen (PWA) for Push notifications.\n"
    ),
}
DEFAULT_WELCOME_SUBJECT = WELCOME_SUBJECTS["el"]
DEFAULT_WELCOME_PLAIN = WELCOME_PLAIN["el"]
DEFAULT_LIBRARY_KEYS = {2, 7}
DEFAULT_LIBRARY_TITLES = {"ταινίες", "σειρές", "movies", "tv shows"}

# End-to-end monotonic deadlines sized strictly below frontend timeout limits:
# - PLEX_LIBRARIES_TIMEOUT_MS = 25s -> 20s backend budget.
# - INVITE_USER_TIMEOUT_MS = 75s -> 55s Plex budget + up to 15s optional SMTP.
PLEX_LIBRARIES_DEADLINE_SECONDS = 20.0
PLEX_INVITE_DEADLINE_SECONDS = 55.0
SHARED_USER_LOOKUP_MIN_BUDGET_SECONDS = 1.0


def _is_default_library(key: int | None, title: str) -> bool:
    if key in DEFAULT_LIBRARY_KEYS:
        return True
    return title.strip().lower() in DEFAULT_LIBRARY_TITLES


async def get_plex_libraries(deadline: float | None = None) -> list[dict[str, Any]]:
    """Fetch plex.tv library sections (with their cloud section IDs) for sharing."""
    if not settings.plex_token or not settings.plex_machine_id:
        raise IntegrationError("plex", "Plex token or machine ID is not configured")
    if is_service_in_maintenance("plex"):
        raise ServiceMaintenanceError("plex")

    effective_deadline = (
        deadline
        if deadline is not None
        else time.monotonic() + PLEX_LIBRARIES_DEADLINE_SECONDS
    )
    url = f"{PLEX_TV}/api/v2/servers/{settings.plex_machine_id}"
    try:
        resp = await plex_tv._send(
            "GET",
            url,
            headers=plex_client_headers(settings.plex_token),
            timeout=build_timeout(15.0),
            deadline=effective_deadline,
        )
    except IntegrationError:
        raise
    except httpx.HTTPError as exc:
        raise IntegrationError(
            "plex",
            format_transport_error(exc, prefix="Could not reach plex.tv"),
        ) from exc

    if resp.status_code >= 400:
        raise IntegrationError(
            "plex",
            f"plex.tv returned HTTP {resp.status_code} while listing libraries",
            status_code=resp.status_code,
        )

    try:
        data = resp.json()
    except ValueError as exc:
        raise IntegrationError(
            "plex",
            "plex.tv returned invalid JSON while listing libraries",
        ) from exc
    if not isinstance(data, dict):
        raise IntegrationError(
            "plex",
            "plex.tv returned unexpected library payload",
        )

    raw_sections = data.get("librarySections")
    if raw_sections is not None and not isinstance(raw_sections, list):
        raise IntegrationError(
            "plex",
            "plex.tv returned unexpected library payload",
        )
    sections = raw_sections or []
    result: list[dict[str, Any]] = []
    for sec in sections:
        if not isinstance(sec, dict):
            continue
        sec_id = sec.get("id")
        if sec_id is None:
            continue
        title = str(sec.get("title") or "")
        key = sec.get("key")
        try:
            key_int = int(key) if key is not None else None
        except (TypeError, ValueError):
            key_int = None
        result.append(
            {
                "id": int(sec_id),
                "key": key_int,
                "title": title,
                "type": str(sec.get("type") or ""),
                "default_selected": _is_default_library(key_int, title),
            }
        )
    result.sort(key=lambda item: (not item["default_selected"], item["title"]))
    return result


def _extract_shared_user_from_xml(xml_text: str, identifier: str) -> dict[str, str | None]:
    """Extract username/email from a plex.tv SharedServer XML response."""
    ident_low = identifier.strip().lower()
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return {"username": None, "email": None}

    candidates = [root] if root.tag == "SharedServer" else list(root.findall(".//SharedServer"))
    for node in candidates:
        uname = (node.attrib.get("username") or "").strip() or None
        email = (node.attrib.get("email") or "").strip() or None
        if len(candidates) == 1:
            return {"username": uname, "email": email}
        if (uname and uname.lower() == ident_low) or (email and email.lower() == ident_low):
            return {"username": uname, "email": email}
    return {"username": None, "email": None}


async def _lookup_shared_user(
    identifier: str,
    deadline: float | None = None,
) -> dict[str, str | None]:
    if deadline is not None and deadline - time.monotonic() < SHARED_USER_LOOKUP_MIN_BUDGET_SECONDS:
        log.debug("Shared server user lookup skipped: insufficient deadline budget")
        return {"username": None, "email": None}

    url = f"{PLEX_TV}/api/servers/{settings.plex_machine_id}/shared_servers"
    try:
        resp = await plex_tv._send(
            "GET",
            url,
            headers=plex_client_headers(settings.plex_token),
            timeout=build_timeout(15.0),
            max_attempts=1,
            deadline=deadline,
        )
        if resp.status_code == 200 and resp.text:
            return _extract_shared_user_from_xml(resp.text, identifier)
    except Exception as exc:  # noqa: BLE001
        log.debug("Shared server user lookup skipped: %s", redact_secrets(str(exc)))
    return {"username": None, "email": None}


async def invite_plex_user(
    identifier: str,
    library_section_ids: list[int] | None = None,
) -> dict[str, Any]:
    """Send a Plex friend/server share invitation for the selected libraries."""
    if not settings.plex_token or not settings.plex_machine_id:
        raise IntegrationError("plex", "Plex token or machine ID is not configured")

    clean_id = identifier.strip()
    if not clean_id:
        raise IntegrationError("plex", "Plex username or email is required")

    if is_service_in_maintenance("plex"):
        raise ServiceMaintenanceError("plex")

    deadline = time.monotonic() + PLEX_INVITE_DEADLINE_SECONDS

    section_ids = library_section_ids
    if not section_ids:
        libs = await get_plex_libraries(deadline=deadline)
        section_ids = [lib["id"] for lib in libs if lib["default_selected"]]
        if not section_ids:
            section_ids = [lib["id"] for lib in libs]

    url = f"{PLEX_TV}/api/servers/{settings.plex_machine_id}/shared_servers"
    headers = {
        **plex_client_headers(settings.plex_token),
        "Content-Type": "application/json",
    }
    payload = {
        "server_id": settings.plex_machine_id,
        "shared_server": {
            "library_section_ids": [int(sid) for sid in section_ids],
            "invited_email": clean_id,
        },
        "sharing_settings": {
            "allowSync": "0",
            "allowCameraUpload": "0",
            "allowChannels": "0",
            "filterMovies": "",
            "filterTelevision": "",
            "filterMusic": "",
        },
    }

    try:
        resp = await plex_tv._send(
            "POST",
            url,
            headers=headers,
            json=payload,
            timeout=build_timeout(20.0),
            connect_only_retries=True,
            deadline=deadline,
        )
        if resp.status_code in {200, 201}:
            resolved = {"username": None, "email": None}
            ctype = (resp.headers.get("content-type") or "").lower()
            if "json" in ctype:
                try:
                    body = resp.json()
                    resolved = {
                        "username": (body.get("username") or "").strip() or None,
                        "email": (body.get("email") or "").strip() or None,
                    }
                except Exception:  # noqa: BLE001
                    pass
            elif resp.text:
                resolved = _extract_shared_user_from_xml(resp.text, clean_id)

            if not resolved.get("email"):
                looked_up = await _lookup_shared_user(clean_id, deadline=deadline)
                resolved["email"] = looked_up.get("email") or resolved.get("email")
                resolved["username"] = looked_up.get("username") or resolved.get("username")

            return {
                "status": "invited",
                "already_shared": False,
                "username": resolved.get("username") or (clean_id if "@" not in clean_id else None),
                "email": resolved.get("email") or (clean_id if "@" in clean_id else None),
                "library_section_ids": section_ids,
            }

        detail = _extract_plex_error(resp)
        low = detail.lower()
        if resp.status_code == 422 and ("already" in low or "exists" in low or "sharing" in low):
            looked_up = await _lookup_shared_user(clean_id, deadline=deadline)
            return {
                "status": "already_shared",
                "already_shared": True,
                "username": looked_up.get("username") or (clean_id if "@" not in clean_id else None),
                "email": looked_up.get("email") or (clean_id if "@" in clean_id else None),
                "library_section_ids": section_ids,
            }

        raise IntegrationError(
            "plex",
            detail or f"Plex invite failed (HTTP {resp.status_code})",
            status_code=resp.status_code,
        )
    except IntegrationError:
        raise
    except httpx.HTTPError as exc:
        raise IntegrationError(
            "plex",
            format_transport_error(exc, prefix="Could not reach plex.tv"),
        ) from exc


def _extract_plex_error(resp: httpx.Response) -> str:
    text = (resp.text or "").strip()
    if not text:
        return f"HTTP {resp.status_code}"
    ctype = (resp.headers.get("content-type") or "").lower()
    if "json" in ctype:
        try:
            body = resp.json()
            errors = body.get("errors")
            if isinstance(errors, list) and errors:
                first = errors[0]
                if isinstance(first, dict) and first.get("message"):
                    return str(first["message"])
            if isinstance(body, dict) and body.get("error"):
                return str(body["error"])
        except Exception:  # noqa: BLE001
            pass
    if text.startswith("<"):
        try:
            root = ET.fromstring(text)
            err = root.find(".//error")
            if err is not None and err.text:
                return err.text.strip()
            if root.attrib.get("status"):
                return str(root.attrib["status"])
        except ET.ParseError:
            pass
    return text[:200]


def _normalize_locale(locale: str | None) -> str:
    raw = (locale or settings.default_locale or "el").strip().lower()
    if raw.startswith("en"):
        return "en"
    if raw.startswith("el"):
        return "el"
    fallback = (settings.default_locale or "el").strip().lower()
    return "en" if fallback.startswith("en") else "el"


def _localized_template_path(path: Path, loc: str) -> Path:
    stem = path.stem
    for known in ("el", "en"):
        if stem.endswith(f".{known}"):
            stem = stem[: -(len(known) + 1)]
            break
    return path.with_name(f"{stem}.{loc}{path.suffix}")


def _resolve_welcome_html_path(locale: str | None = None) -> Path | None:
    loc = _normalize_locale(locale)

    # 1. Prefer locale-specific HTML templates (e.g. welcome.en.html / welcome.el.html).
    localized_candidates: list[Path] = []
    if settings.welcome_template_path:
        localized_candidates.append(_localized_template_path(Path(settings.welcome_template_path), loc))
    localized_candidates.append(settings.content_dir / f"welcome.{loc}.html")
    localized_candidates.append(_localized_template_path(WELCOME_HTML, loc))
    for candidate in localized_candidates:
        if candidate.is_file():
            return candidate

    # 2. Fall back to the generic welcome.html template if available.
    if settings.welcome_template_path:
        custom = Path(settings.welcome_template_path)
        if custom.is_file():
            return custom
    content_welcome = settings.content_dir / "welcome.html"
    if content_welcome.is_file():
        return content_welcome
    if WELCOME_HTML.is_file():
        return WELCOME_HTML
    return None


def _env_smtp_configured() -> bool:
    host = (settings.smtp_host or "").strip()
    sender = (settings.smtp_from or settings.smtp_username or "").strip()
    return bool(host and sender)


def welcome_email_configured() -> bool:
    return _resolve_welcome_html_path() is not None and (
        _env_smtp_configured() or TAUTULLI_DB.is_file()
    )


def _load_tautulli_smtp() -> dict[str, Any]:
    if not TAUTULLI_DB.is_file():
        raise IntegrationError("email", "Tautulli database not found for SMTP config")
    con = sqlite3.connect(f"file:{TAUTULLI_DB}?mode=ro", uri=True)
    try:
        row = con.execute("SELECT email_config FROM newsletters WHERE id = 2").fetchone()
        if not row or not row[0]:
            raise IntegrationError("email", "No SMTP configuration found in Tautulli newsletter")
        return json.loads(row[0])
    finally:
        con.close()


def _resolve_smtp_config() -> dict[str, Any]:
    host = (settings.smtp_host or "").strip()
    if host:
        username = (settings.smtp_username or "").strip() or None
        sender = (settings.smtp_from or username or "").strip()
        if not sender:
            raise IntegrationError(
                "email",
                "SMTP sender address (smtp_from or smtp_username) is not configured",
            )
        return {
            "smtp_server": host,
            "smtp_port": int(settings.smtp_port or 587),
            "smtp_user": username or sender,
            "smtp_password": settings.smtp_password or "",
            "from": sender,
            "from_name": (settings.smtp_from_name or "Morpice Plex").strip() or "Morpice Plex",
            "use_tls": bool(settings.smtp_use_tls),
            "from_env": True,
        }
    return {**_load_tautulli_smtp(), "use_tls": True, "from_env": False}


def _send_welcome_email_sync(
    recipient: str,
    subject: str | None = None,
    *,
    locale: str | None = None,
) -> None:
    loc = _normalize_locale(locale)
    resolved_subject = subject or WELCOME_SUBJECTS[loc]
    plain_body = WELCOME_PLAIN[loc]
    html_path = _resolve_welcome_html_path(loc)
    html_body = html_path.read_text(encoding="utf-8") if html_path is not None else None
    cfg = _resolve_smtp_config()

    sender = cfg["from"]
    from_name = cfg.get("from_name") or "Morpice Plex"
    if html_body is not None:
        msg: MIMEMultipart | MIMEText = MIMEMultipart("alternative")
        msg["Subject"] = resolved_subject
        msg["From"] = f"{from_name} <{sender}>"
        msg["To"] = recipient
        msg.attach(MIMEText(plain_body, "plain", "utf-8"))
        msg.attach(MIMEText(html_body, "html", "utf-8"))
    else:
        msg = MIMEText(plain_body, "plain", "utf-8")
        msg["Subject"] = resolved_subject
        msg["From"] = f"{from_name} <{sender}>"
        msg["To"] = recipient

    server_host = cfg["smtp_server"]
    port = int(cfg.get("smtp_port") or 465)
    user = cfg.get("smtp_user") or sender
    password = cfg.get("smtp_password") or ""

    try:
        if port == 465:
            with smtplib.SMTP_SSL(server_host, port, timeout=15) as smtp:
                if user and (password or not cfg.get("from_env")):
                    smtp.login(user, password)
                smtp.sendmail(sender, [recipient], msg.as_string())
        else:
            with smtplib.SMTP(server_host, port, timeout=15) as smtp:
                if cfg.get("use_tls", True):
                    smtp.starttls()
                if user and (password or not cfg.get("from_env")):
                    smtp.login(user, password)
                smtp.sendmail(sender, [recipient], msg.as_string())
    except (smtplib.SMTPException, OSError) as exc:
        raise IntegrationError("email", f"SMTP send failed: {exc}") from exc


async def send_welcome_email(
    recipient: str,
    subject: str | None = None,
    locale: str | None = None,
) -> None:
    """Send the localized welcome onboarding guide via configured SMTP (or Tautulli fallback)."""
    clean = recipient.strip()
    if "@" not in clean:
        raise IntegrationError("email", "Valid email address is required")
    await asyncio.to_thread(_send_welcome_email_sync, clean, subject, locale=locale)
