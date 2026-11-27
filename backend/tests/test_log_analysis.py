"""Plex log trimming: relevance, size, and — above all — privacy.

The log is server-wide. These assert that one user's question can never pull
another user's activity into the prompt, and that identifying detail is scrubbed
from whatever does survive.
"""

from datetime import datetime, timedelta

from app.agent.log_analysis import extract_relevant_lines, redact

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
