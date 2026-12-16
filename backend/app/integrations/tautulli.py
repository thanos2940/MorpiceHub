"""Tautulli — live sessions, transcode diagnostics, and the user list.

This is the single most important integration: it answers "why am I lagging?",
"why does it look bad?", and "is anyone else watching?".

Tautulli reports *decisions* (direct play / copy / transcode) per stream, but
not a plain-language reason. `derive_playback_diagnosis` turns those decisions
into the causes a user can actually act on, which is what the agent narrates.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any
from urllib.parse import urljoin

from app.config import settings
from app.integrations.base import (
    TTL_LIVE,
    TTL_METADATA,
    IntegrationError,
    ServiceClient,
    async_ttl_cache,
    build_timeout,
    get_http_client,
)
from app.redaction import redact_secrets

log = logging.getLogger(__name__)


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def derive_playback_diagnosis(session: dict) -> dict:
    """Explain, in actionable terms, what this stream is doing and why.

    Returns a dict with the transcode decision, a list of human-readable
    reasons, and a severity the agent can use to decide how alarmed to sound.
    """
    video_decision = (session.get("video_decision") or "").lower()
    audio_decision = (session.get("audio_decision") or "").lower()
    subtitle_decision = (session.get("subtitle_decision") or "").lower()
    transcode_decision = (session.get("transcode_decision") or "").lower()
    state = (session.get("state") or "").lower()

    reasons: list[str] = []
    reason_codes: list[dict[str, Any]] = []

    # Burned-in subtitles are the most common surprise cause: image-based subs
    # (PGS/VOBSUB) cannot be sent as text, so the whole video gets re-encoded.
    if subtitle_decision == "burn":
        reasons.append(
            "subtitles are being burned into the picture, which forces a full "
            "video re-encode"
        )
        reason_codes.append({"code": "subtitles_burned"})

    if video_decision == "transcode":
        source_res = session.get("video_full_resolution") or session.get("video_resolution")
        stream_res = session.get("stream_video_full_resolution") or source_res
        source_codec = (session.get("video_codec") or "").lower()
        stream_codec = (session.get("stream_video_codec") or "").lower()

        if source_res and stream_res and source_res != stream_res:
            reasons.append(
                f"the video is being downscaled from {source_res} to {stream_res}, "
                "usually because of the quality setting in the Plex app or a "
                "bandwidth limit"
            )
            reason_codes.append(
                {
                    "code": "video_downscaled",
                    "source": str(source_res),
                    "target": str(stream_res),
                }
            )
        if source_codec and stream_codec and source_codec != stream_codec:
            reasons.append(
                f"the {source_codec.upper()} video track is not supported by this "
                f"player, so it is being converted to {stream_codec.upper()}"
            )
            reason_codes.append(
                {
                    "code": "video_codec_unsupported",
                    "source": source_codec.upper(),
                    "target": stream_codec.upper(),
                }
            )
        if not reasons:
            reasons.append("the video track is being converted for this player")
            reason_codes.append({"code": "video_transcoding"})

    elif video_decision == "copy":
        reasons.append("the video is being remuxed (repackaged) but not re-encoded, "
                       "which is cheap and should not cause problems")
        reason_codes.append({"code": "video_remuxed"})

    if audio_decision == "transcode":
        source_audio = (session.get("audio_codec") or "").upper()
        channels = session.get("audio_channels")
        channels_int = _to_int(channels) if channels else 0
        detail = f"the {source_audio} audio track" if source_audio else "the audio track"
        if channels and channels_int > 2:
            detail += f" ({channels} channels)"
        reasons.append(f"{detail} is being converted for this device")
        audio_entry: dict[str, Any] = {"code": "audio_transcoding"}
        if source_audio:
            audio_entry["codec"] = source_audio
        if channels_int > 2:
            audio_entry["channels"] = channels_int
        reason_codes.append(audio_entry)

    throttled = str(session.get("transcode_throttled", "0")) in {"1", "true", "True"}
    transcode_speed = session.get("transcode_speed")
    speed = None
    try:
        speed = float(transcode_speed) if transcode_speed else None
    except (TypeError, ValueError):
        speed = None

    # Severity: what should the agent's tone be?
    severity = "ok"
    if state == "buffering":
        severity = "problem"
        reasons.insert(0, "the stream is currently buffering")
        reason_codes.insert(0, {"code": "buffering"})
    elif speed is not None and 0 < speed < 1.0:
        # The server cannot re-encode as fast as playback consumes it.
        severity = "problem"
        reasons.insert(
            0,
            f"the server is transcoding at {speed:.2f}x, slower than real time, "
            "so playback will stall",
        )
        reason_codes.insert(0, {"code": "slow_transcode", "speed": f"{speed:.2f}"})
    elif transcode_decision == "transcode":
        severity = "degraded"

    hw = str(session.get("transcode_hw_encoding", "0")) in {"1", "true", "True"}

    return {
        "decision": transcode_decision or "direct play",
        "video_decision": video_decision or None,
        "audio_decision": audio_decision or None,
        "subtitle_decision": subtitle_decision or None,
        "is_transcoding": transcode_decision == "transcode",
        "hardware_accelerated": hw,
        "throttled": throttled,
        "transcode_speed": speed,
        "severity": severity,
        "reasons": reasons,
        "reason_codes": reason_codes,
    }


def normalise_session(session: dict, *, include_identity: bool) -> dict:
    """Flatten a Tautulli session into the shape the agent and UI consume.

    `include_identity` is the privacy switch: aggregate views pass False so no
    username or title can leak into an answer about other viewers.
    """
    media_type = session.get("media_type")
    if media_type == "episode":
        title = (
            f"{session.get('grandparent_title', '')} "
            f"S{_to_int(session.get('parent_media_index')):02d}"
            f"E{_to_int(session.get('media_index')):02d} — {session.get('title', '')}"
        ).strip()
    else:
        title = session.get("full_title") or session.get("title") or "Unknown"

    data: dict[str, Any] = {
        "session_key": session.get("session_key"),
        "state": session.get("state"),
        "progress_percent": _to_int(session.get("progress_percent")),
        "player": session.get("player"),
        "product": session.get("product"),
        "platform": session.get("platform"),
        "location": session.get("location"),
        "bandwidth_kbps": _to_int(session.get("bandwidth")),
        "stream_bitrate_kbps": _to_int(session.get("stream_bitrate")),
        "quality_profile": session.get("quality_profile"),
        "source_resolution": session.get("video_full_resolution"),
        "stream_resolution": session.get("stream_video_full_resolution"),
        "diagnosis": derive_playback_diagnosis(session),
    }

    if include_identity:
        data["title"] = title
        data["media_type"] = media_type
        data["user"] = session.get("friendly_name") or session.get("user")
        data["user_id"] = str(session.get("user_id", ""))

    return data


class TautulliClient(ServiceClient):
    name = "tautulli"

    def __init__(self) -> None:
        super().__init__(settings.tautulli_url)
        self.api_key = settings.tautulli_api_key
        self._root_lock = asyncio.Lock()

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)

    async def _try_discover_http_root(self, failed_base_url: str | None = None) -> bool:
        """If Tautulli has an HTTP Root (e.g. /tautulli) omitted from TAUTULLI_URL,
        a GET to the base URL will redirect to it."""
        async with self._root_lock:
            if not self.base_url:
                return False
            if failed_base_url is not None and self.base_url != failed_base_url:
                return True
            client = await get_http_client()
            try:
                resp = await client.get(
                    self.base_url,
                    timeout=build_timeout(self.timeout),
                    follow_redirects=False,
                )
                if resp.status_code in (301, 302, 303, 307, 308) and "location" in resp.headers:
                    target = urljoin(f"{self.base_url}/", resp.headers["location"]).rstrip("/")
                    if target and target != self.base_url:
                        log.info("Discovered Tautulli HTTP root: %s -> %s", self.base_url, target)
                        self.base_url = target
                        return True
            except Exception as exc:
                log.debug("HTTP root discovery for Tautulli failed: %s", redact_secrets(str(exc)))
            return False

    async def command(self, cmd: str, **params: Any) -> Any:
        """Call a Tautulli API v2 command and unwrap its envelope."""
        failed_base_url = self.base_url
        try:
            payload = await self.get(
                "/api/v2",
                params={"apikey": self.api_key, "cmd": cmd, **params},
            )
        except IntegrationError as exc:
            if exc.status_code == 404 and await self._try_discover_http_root(failed_base_url):
                payload = await self.get(
                    "/api/v2",
                    params={"apikey": self.api_key, "cmd": cmd, **params},
                )
            else:
                raise
        response = (payload or {}).get("response") or {}
        if response.get("result") != "success":
            raise IntegrationError(
                self.name, response.get("message") or f"command {cmd} failed"
            )
        return response.get("data")

    async def healthcheck(self) -> Any:
        return await self.command("get_server_friendly_name")

    @async_ttl_cache(ttl=TTL_LIVE)
    async def get_activity(self) -> dict:
        return await self.command("get_activity") or {}

    @async_ttl_cache(ttl=TTL_METADATA)
    async def get_users(self) -> list[dict]:
        return await self.command("get_users") or []

    async def find_user(self, plex_user_id: str) -> dict | None:
        """Match a Plex account id against Tautulli's known users.

        Doubles as the authorisation check at login: presence here means the
        account has streamed from this server.
        """
        for user in await self.get_users():
            if str(user.get("user_id")) == str(plex_user_id):
                return user
        return None

    async def get_user_sessions(self, tautulli_user_id: str) -> list[dict]:
        """Active sessions belonging to one user, with full detail.

        Only ever called with the *caller's own* id, resolved server-side from
        their session cookie.
        """
        activity = await self.get_activity()
        return [
            normalise_session(s, include_identity=True)
            for s in activity.get("sessions", [])
            if str(s.get("user_id")) == str(tautulli_user_id)
        ]

    async def get_server_load(self) -> dict:
        """Anonymised server-wide load.

        Privacy is enforced here, in code, rather than by asking the model
        nicely: no username or title is present in the returned structure, so
        there is nothing for the agent to leak even if it were coaxed to try.
        """
        activity = await self.get_activity()
        sessions = activity.get("sessions", [])

        transcoding = sum(
            1 for s in sessions
            if (s.get("transcode_decision") or "").lower() == "transcode"
        )
        buffering = sum(1 for s in sessions if (s.get("state") or "").lower() == "buffering")
        paused = sum(1 for s in sessions if (s.get("state") or "").lower() == "paused")

        total_kbps = _to_int(activity.get("total_bandwidth"))

        return {
            "stream_count": _to_int(activity.get("stream_count"), len(sessions)),
            "transcode_count": transcoding,
            "direct_play_count": _to_int(activity.get("stream_count_direct_play")),
            "direct_stream_count": _to_int(activity.get("stream_count_direct_stream")),
            "buffering_count": buffering,
            "paused_count": paused,
            "total_bandwidth_mbps": round(total_kbps / 1000, 1),
            "lan_bandwidth_mbps": round(_to_int(activity.get("lan_bandwidth")) / 1000, 1),
            "wan_bandwidth_mbps": round(_to_int(activity.get("wan_bandwidth")) / 1000, 1),
            # A rough load signal so the agent can say "the server is busy"
            # without inventing a number.
            "load": (
                "heavy" if transcoding >= 3 or buffering > 0
                else "moderate" if len(sessions) >= 4 or transcoding >= 1
                else "light"
            ),
        }

    async def get_user_history(
        self,
        tautulli_user_id: str,
        length: int = 10,
        *,
        grouping: int | None = None,
    ) -> list[dict]:
        params: dict[str, Any] = {
            "user_id": tautulli_user_id,
            "length": length,
            "order_dir": "desc",
        }
        if grouping is not None:
            params["grouping"] = grouping
        data = await self.command("get_history", **params)
        return (data or {}).get("data", [])

    @async_ttl_cache(ttl=TTL_METADATA)
    async def get_stream_data(self, row_id: int | str) -> dict:
        if not row_id:
            return {}
        data = await self.command("get_stream_data", row_id=row_id)
        return data if isinstance(data, dict) else {}


tautulli = TautulliClient()
