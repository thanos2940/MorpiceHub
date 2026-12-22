"""Plex log trimming: relevance, size, and — above all — privacy.

The log is server-wide. These assert that one user's question can never pull
another user's activity into the prompt, and that identifying detail is scrubbed
from whatever does survive.
"""

import asyncio
import io
import threading
import zipfile
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
import respx

from app.agent.handlers import ToolContext, get_playback_logs
from app.agent.log_analysis import (
    BORING,
    INTERESTING,
    LINE_RE,
    LOUD,
    _iter_lines_reversed,
    _normalize_markers,
    _parse_timestamp,
    _redact_secrets_only,
    extract_relevant_lines,
    redact,
)
from app.integrations.base import (
    DEFAULT_CONNECT_TIMEOUT,
    CircuitBreakerOpenError,
    IntegrationError,
)
from app.integrations.plex import (
    DIAGNOSTICS_LOG_TIMEOUT,
    PlexClient,
    _extract_server_log_tail,
)
from app.models import Role, User

NOW = datetime(2026, 9, 9, 21, 0, 0)


def line(minutes_ago: int, level: str, message: str) -> str:
    stamp = NOW - timedelta(minutes=minutes_ago)
    return f"{stamp.strftime('%b %d, %Y %H:%M:%S.%f')[:-3]} [0x7f00] {level} - {message}"


def build(*entries: str) -> str:
    return "\n".join(entries)


# ---------------------------------------------------------------------------
# Relevance
# ---------------------------------------------------------------------------

def test_keeps_transcode_lines_for_the_asking_user():
    raw = build(
        line(2, "DEBUG", "Codec: transcoding Dune: Part Two for Samsung TV"),
        line(2, "DEBUG", "Request: GET /:/timeline"),
    )
    out = extract_relevant_lines(
        raw, own_markers=["Dune: Part Two"], now=NOW
    )
    assert len(out["lines"]) == 1
    assert "transcoding" in out["lines"][0]


def test_drops_routine_chatter():
    raw = build(
        line(1, "DEBUG", "Statistics: wrote 4 rows"),
        line(1, "DEBUG", "Completed: GET /library/metadata/12/thumb"),
        line(1, "INFO", "Scanning Movies library"),
    )
    assert extract_relevant_lines(raw, now=NOW)["lines"] == []


def test_ignores_lines_older_than_the_window():
    raw = build(
        line(120, "ERROR", "Transcoder crashed"),
        line(1, "ERROR", "Transcoder stalled"),
    )
    out = extract_relevant_lines(raw, within_minutes=30, now=NOW)
    assert len(out["lines"]) == 1
    assert "stalled" in out["lines"][0]


def test_errors_are_kept_even_without_a_user_marker():
    """Server-level failures are nobody's private business and explain a lot."""
    raw = build(line(1, "ERROR", "Transcoder exited unexpectedly"))
    out = extract_relevant_lines(raw, own_markers=["nikos"], now=NOW)
    assert len(out["lines"]) == 1


def test_merely_interesting_lines_need_a_user_marker():
    raw = build(line(1, "DEBUG", "transcoding something unrelated"))
    out = extract_relevant_lines(raw, own_markers=["nikos"], now=NOW)
    assert out["lines"] == []


# ---------------------------------------------------------------------------
# Privacy
# ---------------------------------------------------------------------------

def test_lines_naming_another_user_are_dropped():
    raw = build(
        line(1, "ERROR", "Transcode failed for user maria watching Oppenheimer"),
        line(1, "ERROR", "Transcoder stalled"),
    )
    out = extract_relevant_lines(raw, foreign_markers=["maria"], now=NOW)
    joined = " ".join(out["lines"])
    assert "maria" not in joined
    assert "Oppenheimer" not in joined
    assert "stalled" in joined


def test_foreign_marker_beats_an_error_level():
    """A loud line is still dropped when it belongs to someone else."""
    raw = build(line(1, "ERROR", "Playback error for maria"))
    assert extract_relevant_lines(raw, foreign_markers=["maria"], now=NOW)["lines"] == []


def test_redacts_addresses_tokens_and_paths():
    dirty = (
        "client 192.168.1.44 requested /:/x?X-Plex-Token=abc123XYZ for "
        "/mnt/media/movies/Dune (2024)/Dune.mkv by nikos@example.com"
    )
    clean = redact(dirty)
    assert "192.168.1.44" not in clean
    assert "abc123XYZ" not in clean
    assert "nikos@example.com" not in clean
    assert "/mnt/media/movies" not in clean
    assert "Dune.mkv" in clean  # the filename still carries meaning


def test_redaction_is_applied_to_output_lines():
    raw = build(line(1, "ERROR", "Transcode failed from 10.0.0.5"))
    out = extract_relevant_lines(raw, now=NOW)
    assert "10.0.0.5" not in out["lines"][0]
    assert "[ip]" in out["lines"][0]


# ---------------------------------------------------------------------------
# Size
# ---------------------------------------------------------------------------

def test_output_is_capped_by_line_count():
    raw = build(*[line(1, "ERROR", f"Transcoder stalled {i}") for i in range(500)])
    out = extract_relevant_lines(raw, max_lines=10, now=NOW)
    assert len(out["lines"]) == 10
    assert out["truncated"] is True


def test_output_is_capped_by_characters():
    raw = build(*[line(1, "ERROR", "Transcoder stalled " + "x" * 200) for _ in range(200)])
    out = extract_relevant_lines(raw, max_chars=1000, now=NOW)
    assert sum(len(line_) for line_ in out["lines"]) <= 1000


def test_very_long_line_is_truncated():
    raw = build(line(1, "ERROR", "Transcoder stalled " + "y" * 2000))
    out = extract_relevant_lines(raw, now=NOW)
    assert len(out["lines"][0]) <= 420


def test_chronological_order_is_preserved():
    raw = build(
        line(5, "ERROR", "Transcoder first"),
        line(1, "ERROR", "Transcoder second"),
    )
    out = extract_relevant_lines(raw, now=NOW)
    assert "first" in out["lines"][0]
    assert "second" in out["lines"][1]


def test_empty_and_unparseable_input_is_safe():
    assert extract_relevant_lines("", now=NOW)["lines"] == []
    assert extract_relevant_lines("not a log at all\n\n???", now=NOW)["lines"] == []


# ---------------------------------------------------------------------------
# Async offloading: PlexClient.get_server_log & get_playback_logs
# ---------------------------------------------------------------------------


def _make_plex_client(content: bytes, status_code: int = 200) -> PlexClient:
    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "TEST_PLEX_TOKEN"
    client.get_server_log.cache_clear()
    client._send = AsyncMock(return_value=httpx.Response(status_code, content=content))
    return client


def _make_zip(files: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return buf.getvalue()


@pytest.mark.asyncio
async def test_get_server_log_zip_tail_seek_and_cache():
    prefix = "A" * 500
    tail = "Jun 09, 2025 13:45:01.000 [0x1] INFO - TailLine\n"
    blob = _make_zip({"Logs/Plex Media Server.log": prefix + tail})
    client = _make_plex_client(blob)

    result = await client.get_server_log(max_bytes=len(tail))
    assert result == tail
    assert client._send.await_count == 1

    # Second call with same args hits @async_ttl_cache(ttl=90).
    cached = await client.get_server_log(max_bytes=len(tail))
    assert cached == tail
    assert client._send.await_count == 1


@pytest.mark.asyncio
async def test_get_server_log_plain_text_fallback_and_errors():
    # Plain-text fallback on BadZipFile
    plain = "Jun 09, 2025 13:45:01.000 [0x1] INFO - PlainTextLog\n"
    client_plain = _make_plex_client(plain.encode("utf-8"))
    assert await client_plain.get_server_log(max_bytes=20) == plain[-20:]

    # Unreadable non-zip, non-log payload
    client_bad = _make_plex_client(b"\x00\x01\x02not a zip or log")
    with pytest.raises(IntegrationError, match="log archive was not readable"):
        await client_bad.get_server_log()

    # Empty response body
    client_empty = _make_plex_client(b"")
    with pytest.raises(IntegrationError, match="log archive was empty"):
        await client_empty.get_server_log()

    # ZIP missing Plex Media Server.log
    client_missing = _make_plex_client(_make_zip({"other.log": "hello"}))
    with pytest.raises(IntegrationError, match="main log file not present in archive"):
        await client_missing.get_server_log()


async def _instant_sleep(_seconds: float) -> None:
    return None


@pytest.mark.asyncio
async def test_get_server_log_uses_bounded_diagnostics_timeout(monkeypatch):
    captured_timeouts: list[httpx.Timeout] = []
    tail = "Jun 09, 2025 13:45:01.000 [0x1] INFO - BoundedTimeout\n"
    blob = _make_zip({"Logs/Plex Media Server.log": tail})

    class FakeClient:
        async def request(self, method, url, **kwargs):
            captured_timeouts.append(kwargs["timeout"])
            return httpx.Response(200, content=blob)

    async def fake_get_http_client():
        return FakeClient()

    monkeypatch.setattr("app.integrations.base.get_http_client", fake_get_http_client)

    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "TEST_PLEX_TOKEN"
    client.get_server_log.cache_clear()

    result = await client.get_server_log()
    assert result == tail
    assert len(captured_timeouts) == 1
    assert isinstance(captured_timeouts[0], httpx.Timeout)
    assert captured_timeouts[0].read == DIAGNOSTICS_LOG_TIMEOUT == 30.0
    assert captured_timeouts[0].connect == DEFAULT_CONNECT_TIMEOUT == 3.0


@pytest.mark.asyncio
@respx.mock
async def test_get_server_log_read_timeout_single_attempt_and_isolates_breaker():
    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "TEST_PLEX_TOKEN"
    client.get_server_log.cache_clear()

    logs_route = respx.get("http://plex.local:32400/diagnostics/logs").mock(
        side_effect=httpx.ReadTimeout("archive build too slow")
    )
    health_route = respx.get("http://plex.local:32400/").mock(
        return_value=httpx.Response(200, json={"MediaContainer": {"machineIdentifier": "abc"}})
    )

    # Four consecutive ReadTimeouts: 1 HTTP attempt each (no retry) and 0 breaker failures.
    for _ in range(4):
        with pytest.raises(IntegrationError, match="log download failed"):
            await client.get_server_log()

    assert logs_route.call_count == 4
    assert client.breaker.failures == 0
    assert client.breaker.state == "closed"

    # Unrelated Plex endpoints on the same client remain completely unaffected.
    assert await client.healthcheck() is not None
    assert health_route.call_count == 1
    assert client.breaker.state == "closed"


@pytest.mark.asyncio
@respx.mock
async def test_get_server_log_connect_errors_and_500_still_trip_breaker(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "TEST_PLEX_TOKEN"
    client.get_server_log.cache_clear()

    logs_route = respx.get("http://plex.local:32400/diagnostics/logs").mock(
        side_effect=httpx.ConnectError("connection refused")
    )

    # ConnectError is retried (3 connect-only attempts) and records a breaker failure.
    with pytest.raises(IntegrationError, match="log download failed"):
        await client.get_server_log()
    assert logs_route.call_count == 3
    assert client.breaker.failures == 1
    assert client.breaker.state == "closed"

    # ConnectTimeout also records a breaker failure.
    logs_route.mock(side_effect=httpx.ConnectTimeout("connect timed out"))
    with pytest.raises(IntegrationError, match="log download failed"):
        await client.get_server_log()
    assert logs_route.call_count == 6
    assert client.breaker.failures == 2
    assert client.breaker.state == "closed"

    # HTTP 500 records the third failure and opens the breaker.
    logs_route.mock(return_value=httpx.Response(500, text="internal error"))
    with pytest.raises(IntegrationError, match="HTTP 500 downloading logs"):
        await client.get_server_log()
    assert logs_route.call_count == 7
    assert client.breaker.failures == 3
    assert client.breaker.state == "open"

    # Once open, get_server_log fails fast without hitting HTTP.
    with pytest.raises(CircuitBreakerOpenError):
        await client.get_server_log()
    assert logs_route.call_count == 7


@pytest.mark.asyncio
async def test_get_playback_logs_matches_sync_output_for_user_and_admin():
    now = datetime.now()
    ts = (now - timedelta(minutes=2)).strftime("%b %d, %Y %H:%M:%S.%f")[:-3]
    raw_log = "\n".join(
        [
            f"{ts} [0x1] DEBUG - Transcoding Dune for nikos from 192.168.1.44 /mnt/media/movies/Dune.mkv",
            f"{ts} [0x1] ERROR - Playback failed for maria watching SecretShow",
            f"{ts} [0x1] ERROR - Server transcoder exited unexpectedly X-Plex-Token=TOPSECRET123",
        ]
    )
    zip_bytes = _make_zip({"Plex Media Server.log": raw_log})

    # Standard user
    client_user = _make_plex_client(zip_bytes)
    user = User(id=1, username="nikos", role=Role.USER, tautulli_user_id=None)
    session = MagicMock()
    session.exec.return_value.all.return_value = [("nikos",), ("maria",)]
    ctx_user = ToolContext(user=user, session=session)

    with (
        patch("app.agent.handlers.plex", client_user),
        patch("app.agent.handlers.tautulli") as mock_tautulli,
    ):
        mock_tautulli.configured = False
        user_out = await get_playback_logs(ctx_user)

    expected_user = extract_relevant_lines(
        raw_log,
        own_markers=["nikos"],
        foreign_markers=["maria"],
        admin_unfiltered=False,
        now=now,
    )
    assert user_out["lines"] == expected_user["lines"]
    assert user_out["truncated"] == expected_user["truncated"]
    assert "privacy_note" in user_out
    assert all("maria" not in ln and "192.168.1.44" not in ln and "TOPSECRET123" not in ln for ln in user_out["lines"])

    # Admin user
    client_admin = _make_plex_client(zip_bytes)
    admin = User(id=2, username="admin", role=Role.ADMIN, tautulli_user_id=None)
    ctx_admin = ToolContext(user=admin, session=MagicMock())

    with (
        patch("app.agent.handlers.plex", client_admin),
        patch("app.agent.handlers.tautulli") as mock_tautulli,
    ):
        mock_tautulli.configured = False
        admin_out = await get_playback_logs(ctx_admin)

    expected_admin = extract_relevant_lines(
        raw_log,
        own_markers=["admin"],
        foreign_markers=[],
        admin_unfiltered=True,
        now=now,
    )
    assert admin_out["lines"] == expected_admin["lines"]
    assert admin_out["truncated"] == expected_admin["truncated"]
    assert "privacy_note" not in admin_out
    assert any("maria" in ln for ln in admin_out["lines"])
    assert all("TOPSECRET123" not in ln for ln in admin_out["lines"])


@pytest.mark.asyncio
async def test_get_playback_logs_offloads_to_worker_thread_and_keeps_event_loop_responsive():
    """Regression test: concurrent coroutines must keep progressing while processing a large log.

    Verifies both that ZIP extraction and log scanning run off the event-loop thread
    and that a concurrent heartbeat coroutine makes progress during execution.
    Fails if `asyncio.to_thread` offloading is reverted.
    """
    now = datetime.now()
    recent_lines = []
    for i in range(12_000):
        ts = (now - timedelta(minutes=i % 25)).strftime("%b %d, %Y %H:%M:%S.%f")[:-3]
        if i == 10:
            recent_lines.append(f"{ts} [0x1] DEBUG - Transcoding Dune for nikos")
        else:
            recent_lines.append(
                f"{ts} [0x1] DEBUG - Completed: GET /library/metadata/{i}/thumb padding_{i:06d}"
            )
    zip_bytes = _make_zip({"Plex Media Server.log": "\n".join(recent_lines)})
    client = _make_plex_client(zip_bytes)

    user = User(id=1, username="nikos", role=Role.USER, tautulli_user_id=None)
    session = MagicMock()
    session.exec.return_value.all.return_value = [(f"other_user_{i}",) for i in range(30)]
    ctx = ToolContext(user=user, session=session)

    loop_thread_id = threading.get_ident()
    observed_threads: dict[str, int] = {}

    def tracked_extract_tail(blob: bytes, max_bytes: int, service_name: str = "plex") -> str:
        observed_threads["zip"] = threading.get_ident()
        return _extract_server_log_tail(blob, max_bytes, service_name)

    def tracked_extract_lines(*args, **kwargs) -> dict:
        observed_threads["scan"] = threading.get_ident()
        return extract_relevant_lines(*args, **kwargs)

    done = asyncio.Event()
    ticks_during = 0

    async def heartbeat() -> None:
        nonlocal ticks_during
        while not done.is_set():
            await asyncio.sleep(0.005)
            ticks_during += 1

    hb_task = asyncio.create_task(heartbeat())
    try:
        with (
            patch("app.agent.handlers.plex", client),
            patch("app.agent.handlers.tautulli") as mock_tautulli,
            patch("app.integrations.plex._extract_server_log_tail", side_effect=tracked_extract_tail),
            patch("app.agent.handlers.extract_relevant_lines", side_effect=tracked_extract_lines),
        ):
            mock_tautulli.configured = False
            result = await get_playback_logs(ctx)
    finally:
        done.set()
        await hb_task

    assert result["lines"], "expected at least one matching log line"
    assert observed_threads.get("zip") != loop_thread_id, "ZIP extraction must run off the event loop"
    assert observed_threads.get("scan") != loop_thread_id, "log scanning must run off the event loop"
    assert ticks_during >= 3, f"event loop stalled during get_playback_logs (only {ticks_during} ticks)"


# ---------------------------------------------------------------------------
# Fast timestamp parsing, cutoff breaks, LOUD privacy, and marker scaling
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Jan 01, 2025 00:00:00.000", datetime(2025, 1, 1, 0, 0, 0, 0)),
        ("Feb 29, 2024 12:34:56.005", datetime(2024, 2, 29, 12, 34, 56, 5_000)),
        ("Mar 15, 2025 08:09:10.234", datetime(2025, 3, 15, 8, 9, 10, 234_000)),
        ("Apr 30, 2025 23:59:59.999", datetime(2025, 4, 30, 23, 59, 59, 999_000)),
        ("May 05, 2025 05:05:05.500", datetime(2025, 5, 5, 5, 5, 5, 500_000)),
        ("Jun 09, 2025 13:45:01.234", datetime(2025, 6, 9, 13, 45, 1, 234_000)),
        ("Jul 04, 2025 14:00:00.010", datetime(2025, 7, 4, 14, 0, 0, 10_000)),
        ("Aug 19, 2025 16:20:30.400", datetime(2025, 8, 19, 16, 20, 30, 400_000)),
        ("Sep 09, 2026 21:00:00.000", datetime(2026, 9, 9, 21, 0, 0, 0)),
        ("Oct 31, 2025 18:30:00.123", datetime(2025, 10, 31, 18, 30, 0, 123_000)),
        ("Nov 11, 2025 11:11:11.111", datetime(2025, 11, 11, 11, 11, 11, 111_000)),
        ("Dec 31, 2025 23:59:59.999", datetime(2025, 12, 31, 23, 59, 59, 999_000)),
        ("jun 09, 2025 13:45:01.234", datetime(2025, 6, 9, 13, 45, 1, 234_000)),
        ("JUN 09, 2025 13:45:01.234", datetime(2025, 6, 9, 13, 45, 1, 234_000)),
    ],
)
def test_parse_timestamp_valid_dates(raw: str, expected: datetime):
    assert _parse_timestamp(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "not a timestamp",
        "Foo 09, 2025 13:45:01.234",  # unknown month
        "Feb 29, 2025 13:45:01.234",  # non-leap year
        "Feb 30, 2024 13:45:01.234",  # invalid day
        "Apr 31, 2025 13:45:01.234",  # invalid day
        "Jun 00, 2025 13:45:01.234",  # day 0
        "Jun 09, 2025 24:00:00.000",  # hour 24
        "Jun 09, 2025 13:60:00.000",  # minute 60
        "Jun 09, 2025 13:45:60.000",  # second 60
        "Jun 09-2025 13:45:01.234",   # wrong separator
        "Jun 09, 2025 13:45:01.23",   # truncated ms
        "Jun 09, 2025 13:45:01.2345", # extra digit
        "Jun xx, 2025 13:45:01.234",  # non-numeric day
    ],
)
def test_parse_timestamp_invalid_returns_none(raw: str):
    assert _parse_timestamp(raw) is None


def test_cutoff_break_stops_scan_on_old_boring_line_and_skips_bad_timestamps():
    raw = build(
        line(120, "ERROR", "Transcoder very old error should never be scanned"),
        line(60, "DEBUG", "Completed: GET /library/metadata/1/thumb"),  # old boring triggers break
        "Foo 09, 2025 13:45:01.234 [0x7f00] ERROR - Transcoder error with bad month",
        line(2, "ERROR", "Transcoder recent stall"),
    )
    out = extract_relevant_lines(raw, within_minutes=30, now=NOW)
    assert len(out["lines"]) == 2
    assert "bad month" in out["lines"][0]
    assert "recent stall" in out["lines"][1]
    # Stopped at the 60-minute-old boring line without scanning the 120-minute-old line.
    assert out["scanned"] == 3


@pytest.mark.parametrize("level", ["ERROR", "FATAL", "WARN", "WARNING"])
def test_foreign_marker_drops_all_loud_levels_case_insensitively(level: str):
    raw = build(
        line(1, level, "Playback failure for MaRiA on Apple TV"),
        line(1, level, "Server transcoder crashed"),
    )
    out = extract_relevant_lines(
        raw,
        own_markers=["  NiKoS  "],
        foreign_markers=["", "   ", "  maria  ", "MARIA"],
        now=NOW,
    )
    assert len(out["lines"]) == 1
    assert "Server transcoder crashed" in out["lines"][0]
    assert "maria" not in out["lines"][0].lower()


def test_marker_scaling_preserves_output_across_marker_counts():
    entries = []
    for i in range(6_000):
        minutes_ago = i % 25
        if i % 1_000 == 0:
            entries.append(line(minutes_ago, "DEBUG", "Transcoding Dune: Part Two for nikos"))
        elif i % 1_000 == 500:
            entries.append(line(minutes_ago, "ERROR", "Transcode failed for other_user_42"))
        else:
            entries.append(line(minutes_ago, "DEBUG", f"Completed: GET /library/metadata/{i}/thumb"))
    raw = build(*entries)

    out_60 = extract_relevant_lines(
        raw,
        own_markers=["nikos", "Dune: Part Two"],
        foreign_markers=[f"other_user_{j}" for j in range(60)],
        now=NOW,
    )
    out_120 = extract_relevant_lines(
        raw,
        own_markers=["nikos", "Dune: Part Two"],
        foreign_markers=[f"other_user_{j}" for j in range(120)],
        now=NOW,
    )

    assert out_60 == out_120
    assert len(out_60["lines"]) == 6
    assert out_60["scanned"] == 6_000
    assert all("other_user_42" not in ln for ln in out_60["lines"])


# ---------------------------------------------------------------------------
# Streaming reverse scan, microsecond cutoffs, irregular headers, and parity
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "\n",
        "\r\n",
        "\n\n",
        "\r\n\r\n",
        "single line",
        "single line\n",
        "single line\r\n",
        "first\nsecond\nthird",
        "first\nsecond\nthird\n",
        "first\r\nsecond\r\nthird\r\n",
        "first\r\nsecond\nthird\r\n\n",
        "first\rsecond\rthird\r",
        "\nleading empty\n",
    ],
)
def test_iter_lines_reversed_matches_splitlines_exactly(raw: str):
    assert list(_iter_lines_reversed(raw)) == list(reversed(raw.splitlines()))


def test_extract_relevant_lines_handles_crlf_trailing_newlines_and_cr_only():
    entries = [
        line(2, "DEBUG", "Transcoding Dune: Part Two for nikos"),
        line(1, "ERROR", "Transcoder stalled"),
    ]
    expected = extract_relevant_lines("\n".join(entries), own_markers=["nikos"], now=NOW)
    assert extract_relevant_lines("\n".join(entries) + "\n", own_markers=["nikos"], now=NOW) == expected
    assert extract_relevant_lines("\r\n".join(entries) + "\r\n", own_markers=["nikos"], now=NOW) == expected
    assert extract_relevant_lines("\r".join(entries) + "\r", own_markers=["nikos"], now=NOW) == expected


def test_microsecond_cutoff_boundaries_match_datetime_comparison():
    # Exact millisecond cutoff (microsecond % 1000 == 0): equal ms is KEPT, -1 ms breaks.
    now_exact = datetime(2026, 9, 9, 21, 0, 0, 123_000)
    raw_exact = build(
        "Sep 09, 2026 20:30:00.122 [0x1] ERROR - Transcoder before cutoff",
        "Sep 09, 2026 20:30:00.123 [0x1] ERROR - Transcoder exact cutoff",
        "Sep 09, 2026 20:30:00.124 [0x1] ERROR - Transcoder after cutoff",
    )
    out_exact = extract_relevant_lines(raw_exact, within_minutes=30, now=now_exact)
    assert [ln.split(" - ", 1)[1] for ln in out_exact["lines"]] == [
        "Transcoder exact cutoff",
        "Transcoder after cutoff",
    ]
    assert out_exact["scanned"] == 3

    # Nonzero sub-millisecond cutoff (microsecond % 1000 != 0): equal ms is < cutoff so it BREAKS.
    now_sub_ms = datetime(2026, 9, 9, 21, 0, 0, 123_456)
    out_sub_ms = extract_relevant_lines(raw_exact, within_minutes=30, now=now_sub_ms)
    assert [ln.split(" - ", 1)[1] for ln in out_sub_ms["lines"]] == [
        "Transcoder after cutoff",
    ]
    assert out_sub_ms["scanned"] == 2


def test_irregular_whitespace_and_nonstandard_headers_match_line_re():
    ts = (NOW - timedelta(minutes=2)).strftime("%b %d, %Y %H:%M:%S.%f")[:-3]
    raw = build(
        f"{ts}  [0x7f00]  ERROR  -  Transcoder multi-space header",
        f"{ts}\t[0x7f00]\tDEBUG\t-\tTranscoding Dune: Part Two for nikos",
        f"{ts} [0x7f00] TRACE - Transcoding Dune: Part Two for nikos",
        f"{ts} [0x7f00] ERROR -   leading spaces stripped like LINE_RE",
        f"{ts} [0x7f00] ERROR - ",
        f"{ts} [0x7f00] ERROR - [bracket] in message still works",
        f"!!! 09, 2026 20:58:00.000 [0x7f00] ERROR - non-word month rejected",
        f"{ts} [bad]bracket] ERROR - stray bracket rejected",
    )
    out = extract_relevant_lines(raw, own_markers=["nikos"], now=NOW)
    messages = [ln.split(" - ", 1)[1] for ln in out["lines"]]
    assert messages == [
        "Transcoder multi-space header",
        "Transcoding Dune: Part Two for nikos",
        "Transcoding Dune: Part Two for nikos",
        "leading spaces stripped like LINE_RE",
        "",
        "[bracket] in message still works",
    ]


def test_invalid_dates_and_times_do_not_trigger_cutoff_break():
    raw = build(
        line(2, "ERROR", "Transcoder earliest valid error"),
        "Feb 29, 2025 13:45:01.234 [0x7f00] ERROR - Transcoder invalid leap day",
        "Foo 09, 2025 13:45:01.234 [0x7f00] ERROR - Transcoder invalid month",
        "Jun 09, 2025 24:00:00.000 [0x7f00] ERROR - Transcoder invalid hour on old date",
        "Sep 09, 2026 13:60:00.000 [0x7f00] ERROR - Transcoder invalid minute",
        "Sep 09, 2026 13:45:60.000 [0x7f00] ERROR - Transcoder invalid second",
        line(1, "ERROR", "Transcoder latest valid error"),
    )
    out = extract_relevant_lines(raw, within_minutes=30, now=NOW)
    assert len(out["lines"]) == 7
    assert out["scanned"] == 7


def test_loud_boring_lines_are_dropped_and_old_boring_still_breaks():
    raw = build(
        line(10, "ERROR", "Transcoder error before old boring line"),
        line(45, "DEBUG", "Statistics: old boring triggers break"),
        line(2, "ERROR", "Completed: GET /library/metadata/1/thumb"),
        line(1, "WARN", "Statistics: wrote 9 rows"),
        line(1, "ERROR", "Transcoder real error"),
    )
    out = extract_relevant_lines(raw, within_minutes=30, now=NOW)
    assert len(out["lines"]) == 1
    assert "Transcoder real error" in out["lines"][0]
    assert out["scanned"] == 4


def _reference_extract_relevant_lines(
    raw: str,
    *,
    own_markers=(),
    foreign_markers=(),
    within_minutes: int = 30,
    max_lines: int = 60,
    max_chars: int = 6000,
    now: datetime | None = None,
    admin_unfiltered: bool = False,
) -> dict:
    """Unoptimized baseline reference matching the original algorithm."""
    if not raw:
        return {"lines": [], "scanned": 0, "matched": 0, "truncated": False}
    reference = now or datetime.now()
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
    picked: list[str] = []
    scanned = 0
    matched = 0
    budget = max_chars
    for ln in reversed(raw.splitlines()):
        scanned += 1
        parsed = LINE_RE.match(ln)
        if not parsed:
            continue
        stamp = _parse_timestamp(parsed["ts"])
        if stamp is not None and stamp < cutoff:
            break
        message = parsed["message"]
        lowered = message.lower()
        if BORING.search(lowered):
            continue
        level = parsed["level"]
        is_loud = level in LOUD
        if not is_loud and not INTERESTING.search(lowered):
            continue
        if foreign_needles and any(m in lowered for m in foreign_needles):
            continue
        if not is_loud and own_needles and not any(m in lowered for m in own_needles):
            continue
        matched += 1
        cleaned = _redact_secrets_only(message) if admin_unfiltered else redact(message)
        entry = f"{parsed['ts']} {level} - {cleaned}"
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


@pytest.mark.parametrize("early_exit", [True, False])
@pytest.mark.parametrize("admin_unfiltered", [False, True])
def test_optimized_scan_matches_reference_parity(early_exit: bool, admin_unfiltered: bool):
    entries = []
    if early_exit:
        for i in range(400):
            entries.append(line(45 + (i % 30), "DEBUG", f"Request: /status/sessions {i}"))
    for i in range(600):
        minutes_ago = i % 29
        if i % 90 == 0:
            entries.append(
                line(minutes_ago, "DEBUG", f"Transcoding Dune: Part Two for nikos from 10.0.0.{i % 250}")
            )
        elif i % 90 == 30:
            entries.append(
                line(minutes_ago, "ERROR", f"Playback failed for maria watching SecretShow {i}")
            )
        elif i % 90 == 60:
            entries.append(
                line(minutes_ago, "WARNING", f"Hardware transcoder throttled X-Plex-Token=SECRET{i}")
            )
        elif i % 5 == 0:
            entries.append(
                line(minutes_ago, "DEBUG", f"Completed: GET /library/metadata/{i}/thumb")
            )
        else:
            entries.append(
                line(minutes_ago, "DEBUG", f"Auth: authenticated user 1 as nikos session {i}")
            )
    raw = "\r\n".join(entries) + "\r\n"
    kwargs = dict(
        own_markers=["nikos", "Dune: Part Two"],
        foreign_markers=["maria", "other_user"],
        within_minutes=30,
        now=NOW + timedelta(microseconds=500),
        admin_unfiltered=admin_unfiltered,
    )
    assert extract_relevant_lines(raw, **kwargs) == _reference_extract_relevant_lines(raw, **kwargs)



