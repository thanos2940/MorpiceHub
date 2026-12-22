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
from collections.abc import Iterator, Sequence
from datetime import date, datetime, timedelta

from app.redaction import redact_secrets

# "Jun 09, 2025 13:45:01.234 [0x7f8b1c00] DEBUG - message"
LINE_RE = re.compile(
    r"^(?P<ts>\w{3} \d{2}, \d{4} \d{2}:\d{2}:\d{2}\.\d{3})\s+"
    r"\[(?P<thread>[^\]]*)\]\s+"
    r"(?P<level>[A-Z]+)\s+-\s+"
    r"(?P<message>.*)$"
)
TS_FORMAT = "%b %d, %Y %H:%M:%S.%f"
_MONTHS = {
    "Jan": 1,
    "Feb": 2,
    "Mar": 3,
    "Apr": 4,
    "May": 5,
    "Jun": 6,
    "Jul": 7,
    "Aug": 8,
    "Sep": 9,
    "Oct": 10,
    "Nov": 11,
    "Dec": 12,
}
_MONTHS_LOWER = {k.lower(): v for k, v in _MONTHS.items()}
_STANDARD_LEVELS = frozenset({"DEBUG", "INFO", "WARN", "WARNING", "ERROR", "FATAL", "VERBOSE"})
_HOURS = frozenset(f"{i:02d}" for i in range(24))
_MIN_SEC = frozenset(f"{i:02d}" for i in range(60))
_MILLIS = frozenset(f"{i:03d}" for i in range(1000))

# What actually explains a playback complaint. Matched against lowercased messages.
# Branches are prefix-grouped with re.ASCII so CPython's regex engine keeps its
# fast character-set scan (re.IGNORECASE on large alternations disables it).
INTERESTING = re.compile(
    r"t(?:ranscod|hrottl|ime(?:out|d out)|erminat|oo slow)|"
    r"direct\s?(?:play|stream)|"
    r"b(?:uffer|andwidth|urn)|"
    r"s(?:egment|tall|ubtitle)|"
    r"co(?:dec|nversion)|"
    r"hardware|insufficient",
    re.ASCII,
)
LOUD = {"ERROR", "FATAL", "WARN", "WARNING"}

# Noise that matches INTERESTING but never explains anything. Matched against lowercased messages.
BORING = re.compile(
    r"completed:|request: (?:get|post) /:/timeline|/library/metadata/\d+/thumb|"
    r"statistics:|plugin |scanning |refreshing |it's been \d+ seconds",
    re.ASCII,
)

IPV4 = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
IPV6 = re.compile(r"\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{0,4}\b", re.IGNORECASE)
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
    text = redact_secrets(text)
    text = EMAIL.sub("[email]", text)
    text = IPV4.sub("[ip]", text)
    text = IPV6.sub("[ip]", text)
    text = PATH.sub(r".../\1", text)
    text = WINPATH.sub(r"...\\\1", text)
    return text


def _redact_secrets_only(text: str) -> str:
    """Strip auth tokens and API keys while preserving paths/IPs for admin triage."""
    return redact_secrets(text)


def _parse_timestamp(raw: str) -> datetime | None:
    if (
        len(raw) != 25
        or raw[3] != " "
        or raw[6:8] != ", "
        or raw[12] != " "
        or raw[15] != ":"
        or raw[18] != ":"
        or raw[21] != "."
    ):
        return None
    month = _MONTHS.get(raw[:3])
    if month is None:
        month = _MONTHS_LOWER.get(raw[:3].lower())
        if month is None:
            return None
    try:
        return datetime(
            int(raw[8:12]),
            month,
            int(raw[4:6]),
            int(raw[13:15]),
            int(raw[16:18]),
            int(raw[19:21]),
            int(raw[22:25]) * 1000,
        )
    except ValueError:
        return None


def _iter_lines_reversed(raw: str) -> Iterator[str]:
    """Yield lines from `raw` in reverse order without upfront splitting.

    Matches `reversed(raw.splitlines())` for LF, CRLF, and CR-only inputs.
    """
    if not raw:
        return
    if "\n" not in raw and "\r" in raw:
        yield from reversed(raw.splitlines())
        return
    end = len(raw)
    if raw[end - 1] == "\n":
        end -= 1
    rfind = raw.rfind
    while True:
        nl = rfind("\n", 0, end)
        start = nl + 1
        line_end = end - 1 if end > start and raw[end - 1] == "\r" else end
        yield raw[start:line_end]
        if nl < 0:
            break
        end = nl


def _compare_date_part(date_str: str, cutoff_date: tuple[int, int, int]) -> int | None:
    """Compare a `MMM DD, YYYY` date string against `cutoff_date`.

    Returns -1 if before cutoff_date, 0 if equal, 1 if after, or None if invalid.
    """
    if len(date_str) != 12 or date_str[3] != " " or date_str[6:8] != ", ":
        return None
    month = _MONTHS.get(date_str[:3])
    if month is None:
        month = _MONTHS_LOWER.get(date_str[:3].lower())
        if month is None:
            return None
    day_str = date_str[4:6]
    year_str = date_str[8:12]
    if not (day_str.isascii() and day_str.isdigit() and year_str.isascii() and year_str.isdigit()):
        return None
    year = int(year_str)
    day = int(day_str)
    try:
        date(year, month, day)
    except ValueError:
        return None
    line_date = (year, month, day)
    if line_date < cutoff_date:
        return -1
    if line_date > cutoff_date:
        return 1
    return 0


def _normalize_markers(needles: Sequence[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(cleaned.lower() for n in needles if n and (cleaned := n.strip())))


def _mentions(message: str, needles: Sequence[str]) -> bool:
    normalized = _normalize_markers(needles)
    if not normalized:
        return False
    lowered = message.lower()
    return any(n in lowered for n in normalized)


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

    reference = now or datetime.now()
    # Log timestamps carry no year-agnostic timezone info; compare
    # naively against local time, which is what the server writes.
    cutoff = reference - timedelta(minutes=within_minutes)

    foreign_needles = (
        _normalize_markers(foreign_markers)
        if not admin_unfiltered and foreign_markers
        else ()
    )
    own_needles = (
        _normalize_markers(own_markers)
        if not admin_unfiltered and own_markers
        else ()
    )

    cutoff_date = (cutoff.year, cutoff.month, cutoff.day)
    cutoff_time = (
        f"{cutoff.hour:02d}:{cutoff.minute:02d}:{cutoff.second:02d}."
        f"{cutoff.microsecond // 1000:03d}"
    )
    cutoff_has_sub_ms = (cutoff.microsecond % 1000) != 0
    date_cache: dict[str, int | None] = {}
    last_date_str = ""
    last_date_cmp: int | None = None

    line_re_match = LINE_RE.match
    interesting_search = INTERESTING.search
    boring_search = BORING.search
    loud_levels = LOUD
    standard_levels = _STANDARD_LEVELS
    hours = _HOURS
    min_sec = _MIN_SEC
    millis = _MILLIS

    picked: list[str] = []
    scanned = 0
    matched = 0
    budget = max_chars

    for line in _iter_lines_reversed(raw):
        scanned += 1
        line_len = len(line)
        fast_ok = False
        ts: str | None = None
        level = ""
        message = ""

        if (
            line_len >= 33
            and line[25:27] == " ["
            and line[12] == " "
            and line[15] == ":"
            and line[18] == ":"
            and line[21] == "."
        ):
            rb = line.find("]", 27)
            if rb != -1 and rb + 1 < line_len and line[rb + 1] == " ":
                level_start = rb + 2
                if line[level_start : level_start + 8] == "DEBUG - ":
                    cand_level = "DEBUG"
                    cand_msg_start = level_start + 8
                else:
                    sep = line.find(" - ", level_start, level_start + 10)
                    if sep > level_start:
                        cand_level = line[level_start:sep]
                        if cand_level not in standard_levels:
                            cand_level = ""
                        cand_msg_start = sep + 3
                    else:
                        cand_level = ""
                        cand_msg_start = 0

                if cand_level and (
                    cand_msg_start == line_len or "!" <= line[cand_msg_start] <= "~"
                ):
                    date_str = line[:12]
                    if date_str == last_date_str:
                        date_cmp = last_date_cmp
                    else:
                        if date_str in date_cache:
                            date_cmp = date_cache[date_str]
                        else:
                            date_cmp = _compare_date_part(date_str, cutoff_date)
                            date_cache[date_str] = date_cmp
                        last_date_str = date_str
                        last_date_cmp = date_cmp
                    if date_cmp is not None and (
                        line[13:15] in hours
                        and line[16:18] in min_sec
                        and line[19:21] in min_sec
                        and line[22:25] in millis
                    ):
                        if date_cmp < 0:
                            break
                        if date_cmp == 0:
                            time_str = line[13:25]
                            if (
                                time_str <= cutoff_time
                                if cutoff_has_sub_ms
                                else time_str < cutoff_time
                            ):
                                break
                        level = cand_level
                        message = line[cand_msg_start:]
                        fast_ok = True

        if not fast_ok:
            parsed = line_re_match(line)
            if not parsed:
                continue
            ts = parsed["ts"]
            date_str = ts[:12]
            if date_str == last_date_str:
                date_cmp = last_date_cmp
            else:
                if date_str in date_cache:
                    date_cmp = date_cache[date_str]
                else:
                    date_cmp = _compare_date_part(date_str, cutoff_date)
                    date_cache[date_str] = date_cmp
                last_date_str = date_str
                last_date_cmp = date_cmp
            if date_cmp is not None and date_cmp <= 0:
                if (
                    ts[13:15] in hours
                    and ts[16:18] in min_sec
                    and ts[19:21] in min_sec
                    and ts[22:25] in millis
                ):
                    if date_cmp < 0:
                        break
                    time_str = ts[13:25]
                    if (
                        time_str <= cutoff_time
                        if cutoff_has_sub_ms
                        else time_str < cutoff_time
                    ):
                        break
                elif not ts.isascii():
                    stamp = _parse_timestamp(ts)
                    if stamp is not None and stamp < cutoff:
                        break
            level = parsed["level"]
            message = parsed["message"]

        is_loud = level in loud_levels
        lowered = message.lower()
        if not is_loud and not interesting_search(lowered):
            continue
        if boring_search(lowered):
            continue

        if foreign_needles and any(m in lowered for m in foreign_needles):
            continue
        # A line that is merely "interesting" must also be about this user,
        # unless it is a genuine error (already scrubbed of foreign_markers above).
        if not is_loud and own_needles and not any(m in lowered for m in own_needles):
            continue

        matched += 1
        cleaned_message = _redact_secrets_only(message) if admin_unfiltered else redact(message)
        entry = f"{line[:25] if ts is None else ts} {level} - {cleaned_message}"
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
