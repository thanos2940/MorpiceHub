"""The transcode-reason logic behind every "why am I lagging?" answer."""

from app.integrations.tautulli import derive_playback_diagnosis, normalise_session


def session(**overrides) -> dict:
    base = {
        "state": "playing",
        "transcode_decision": "direct play",
        "video_decision": "direct play",
        "audio_decision": "direct play",
        "subtitle_decision": "",
        "video_codec": "h264",
        "stream_video_codec": "h264",
        "video_full_resolution": "1080p",
        "stream_video_full_resolution": "1080p",
    }
    base.update(overrides)
    return base


def test_direct_play_is_clean():
    result = derive_playback_diagnosis(session())
    assert result["severity"] == "ok"
    assert result["is_transcoding"] is False
    assert result["reasons"] == []


def test_downscale_is_attributed_to_quality_setting():
    result = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            video_decision="transcode",
            video_full_resolution="4k",
            stream_video_full_resolution="1080p",
        )
    )
    assert result["is_transcoding"] is True
    assert result["severity"] == "degraded"
    joined = " ".join(result["reasons"])
    assert "4k" in joined and "1080p" in joined
    assert "quality setting" in joined


def test_unsupported_codec_is_named():
    result = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            video_decision="transcode",
            video_codec="hevc",
            stream_video_codec="h264",
        )
    )
    joined = " ".join(result["reasons"])
    assert "HEVC" in joined and "H264" in joined


def test_burned_subtitles_are_flagged_first():
    """The most actionable cause should lead, since users can fix this one."""
    result = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            video_decision="transcode",
            subtitle_decision="burn",
        )
    )
    assert "burned into the picture" in result["reasons"][0]


def test_buffering_escalates_severity_and_leads():
    result = derive_playback_diagnosis(
        session(state="buffering", transcode_decision="transcode", video_decision="transcode")
    )
    assert result["severity"] == "problem"
    assert "buffering" in result["reasons"][0]


def test_slow_transcode_is_a_problem_even_while_playing():
    result = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            video_decision="transcode",
            transcode_speed="0.7",
        )
    )
    assert result["severity"] == "problem"
    assert "slower than real time" in result["reasons"][0]


def test_audio_only_transcode_mentions_channels():
    result = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            audio_decision="transcode",
            audio_codec="truehd",
            audio_channels="8",
        )
    )
    joined = " ".join(result["reasons"])
    assert "TRUEHD" in joined and "8 channels" in joined


def test_episode_titles_are_formatted_readably():
    normalised = normalise_session(
        {
            "media_type": "episode",
            "grandparent_title": "The Bear",
            "parent_media_index": "3",
            "media_index": "7",
            "title": "Legacy",
            "user_id": "1001",
            "friendly_name": "nikos",
        },
        include_identity=True,
    )
    assert normalised["title"] == "The Bear S03E07 — Legacy"


def test_anonymous_sessions_carry_no_identity():
    """The privacy guarantee at its narrowest point."""
    normalised = normalise_session(
        {
            "media_type": "movie",
            "full_title": "Dune",
            "user_id": "1001",
            "friendly_name": "nikos",
            "user": "nikos",
        },
        include_identity=False,
    )
    serialised = str(normalised)
    assert "nikos" not in serialised
    assert "Dune" not in serialised
    assert "user" not in normalised
    assert "title" not in normalised


def test_reason_codes_cover_all_playback_diagnosis_causes():
    clean = derive_playback_diagnosis(session())
    assert clean["reason_codes"] == []

    complex_stream = derive_playback_diagnosis(
        session(
            state="buffering",
            transcode_decision="transcode",
            video_decision="transcode",
            audio_decision="transcode",
            subtitle_decision="burn",
            video_full_resolution="4k",
            stream_video_full_resolution="1080p",
            video_codec="hevc",
            stream_video_codec="h264",
            audio_codec="truehd",
            audio_channels="8",
        )
    )
    assert complex_stream["reason_codes"] == [
        {"code": "buffering"},
        {"code": "subtitles_burned"},
        {"code": "video_downscaled", "source": "4k", "target": "1080p"},
        {"code": "video_codec_unsupported", "source": "HEVC", "target": "H264"},
        {"code": "audio_transcoding", "codec": "TRUEHD", "channels": 8},
    ]

    slow = derive_playback_diagnosis(
        session(
            transcode_decision="transcode",
            video_decision="transcode",
            transcode_speed="0.72",
        )
    )
    assert slow["reason_codes"] == [
        {"code": "slow_transcode", "speed": "0.72"},
        {"code": "video_transcoding"},
    ]

    remux = derive_playback_diagnosis(
        session(
            transcode_decision="copy",
            video_decision="copy",
        )
    )
    assert remux["reason_codes"] == [{"code": "video_remuxed"}]

