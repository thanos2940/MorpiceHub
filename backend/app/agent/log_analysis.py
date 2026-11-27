"""Turn a Plex Media Server log into something worth sending to the model.

Three problems make raw logs unusable here, and this module exists for all
three:

1. **Size.** `Plex Media Server.log` is routinely tens of megabytes. Nothing
   like it fits in a prompt, and paying to send it would be absurd.
2. **Signal.** The overwhelming majority of lines are routine chatter. What
   diagnoses a stuttering stream is a handful of transcode decisions, throttle
   warnings and errors.
3. **Privacy.** The log is server-wide. It names every user, every title and
   every IP. Handing it to the model during one person's conversation would
   leak what everyone else is watching, so lines are admitted only when they
   are demonstrably about the person asking, or about the server itself.

The output is deliberately small: a few dozen redacted lines at most.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from datetime import datetime, timedelta

# "Jun 09, 2025 13:45:01.234 [0x7f8b1c00] DEBUG - message"
LINE_RE = re.compile(
    r"^(?P<ts>\w{3} \d{2}, \d{4} \d{2}:\d{2}:\d{2}\.\d{3})\s+"
    r"\[(?P<thread>[^\]]*)\]\s+"
    r"(?P<level>[A-Z]+)\s+-\s+"
    r"(?P<message>.*)$"
)
TS_FORMAT = "%b %d, %Y %H:%M:%S.%f"

# What actually explains a playback complaint.
INTERESTING = re.compile(
    r"transcod|direct\s?play|direct\s?stream|buffer|throttl|bandwidth|"
    r"segment|stall|timeout|timed out|codec|hardware|subtitle|burn|"
    r"terminat|insufficient|too slow|conversion",
    re.I,
)
LOUD = {"ERROR", "FATAL", "WARN", "WARNING"}

# Noise that matches INTERESTING but never explains anything.
BORING = re.compile(
    r"Completed:|Request: (GET|POST) /:/timeline|/library/metadata/\d+/thumb|"
    r"Statistics:|Plugin |Scanning |Refreshing |It's been \d+ seconds",
    re.I,
)

IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
IPV6 = re.compile(r"\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{0,4}\b", re.I)
TOKEN = re.compile(r"(X-Plex-Token=|token=)[A-Za-z0-9_\-]+", re.I)
EMAIL = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.]+\b")
# Keep the filename, drop the directory tree it sits in.
# Media directories routinely contain brackets, ampersands and punctuation
# ("Dune (2024)", "S01E02 - Title"), so path segments are permissive. Only the
# final component survives — the directory tree says where the server keeps its
# files, which is nobody's business and no help in a diagnosis.
_SEG = r"[\w .()\[\]\-'&,+!#@]+"
PATH = re.compile(rf"(?:/{_SEG}){{2,}}/({_SEG}\.\w{{2,4}})")
WINPATH = re.compile(rf"[A-Za-z]:\\(?:{_SEG}\\)+({_SEG}\.\w{{2,4}})")


def redact(text: str) -> str:
    """Strip anything identifying that survives the relevance filter."""
    text = TOKEN.sub(r"\1[redacted]", text)
    text = EMAIL.sub("[email]", text)
    text = IPV4.sub("[ip]", text)
    text = IPV6.sub("[ip]", text)
    text = PATH.sub(r".../\1", text)
    text = WINPATH.sub(r"...\\\1", text)
    return text


def _redact_secrets_only(text: str) -> str:
    """Strip Plex auth tokens while preserving paths/IPs for admin triage."""
    return TOKEN.sub(r"\1[redacted]", text)


def _parse_timestamp(raw: str) -> datetime | None:
    try:
        return datetime.strptime(raw, TS_FORMAT)
    except ValueError:
        return None


def _mentions(message: str, needles: Sequence[str]) -> bool:
    lowered = message.lower()
    return any(n.strip() and n.strip().lower() in lowered for n in needles if n)


def extract_relevant_lines(
    raw: str,
    *,
    own_markers: Sequence[str] = (),
    foreign_markers: Sequence[str] = (),
    within_minutes: int = 30,
    max_lines: int = 60,
    max_chars: int = 6000,
    now: datetime | None = None,
    admin_unfiltered: bool = False,
) -> dict:
    """Reduce a Plex log to the recent lines that explain this user's problem.

    `own_markers` are strings that tie a line to the asking user — their
    username, player name, and the title they are watching. `foreign_markers`
    are the same for everybody else; any line carrying one is dropped even if
    it looks relevant (including ERROR/WARN lines), because it is not this
    user's business. Set `admin_unfiltered=True` only for `Role.ADMIN` triage.

    Scanning runs backwards from the end of the file: the interesting lines are
    always the most recent ones, and a large log should not be walked in full.
    """
    if not raw:
        return {"lines": [], "scanned": 0, "matched": 0, "truncated": False}

    cutoff: datetime | None = None
    reference = now or datetime.now()

    lines = raw.splitlines()
    picked: list[str] = []
    scanned = 0
    matched = 0
    budget = max_chars

    for line in reversed(lines):
        scanned += 1
        parsed = LINE_RE.match(line)
        if not parsed:
            continue

        stamp = _parse_timestamp(parsed["ts"])
        if stamp is not None:
            # Log timestamps carry no year-agnostic timezone info; compare
            # naively against local time, which is what the server writes.
            if cutoff is None:
                cutoff = reference - timedelta(minutes=within_minutes)
            if stamp < cutoff:
                break

        message = parsed["message"]
        if not admin_unfiltered and foreign_markers and _mentions(message, foreign_markers):
            continue
        if BORING.search(message):
            continue

        level = parsed["level"].upper()
        relevant = level in LOUD or INTERESTING.search(message)
        if not relevant:
            continue
        # A line that is merely "interesting" must also be about this user,
        # unless it is a genuine error (already scrubbed of foreign_markers above).
        if (
            not admin_unfiltered
            and level not in LOUD
            and own_markers
            and not _mentions(message, own_markers)
        ):
            continue

        matched += 1
        cleaned_message = _redact_secrets_only(message) if admin_unfiltered else redact(message)
        entry = f"{parsed['ts']} {level} - {cleaned_message}"
        if len(entry) > 400:
            entry = entry[:400] + "…"
        if len(entry) + 1 > budget or len(picked) >= max_lines:
            break
        budget -= len(entry) + 1
        picked.append(entry)

    picked.reverse()
    return {
        "lines": picked,
        "scanned": scanned,
        "matched": matched,
        "truncated": matched > len(picked),
    }
