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
import time
from typing import Any
from urllib.parse import SplitResult, urljoin, urlsplit, urlunsplit

import httpx

from app.config import settings
from app.integrations.base import (
    TTL_LIVE,
    TTL_METADATA,
    CircuitBreakerOpenError,
    IntegrationError,
    NotConfigured,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
)
from app.redaction import redact_secrets

log = logging.getLogger(__name__)

ROOT_DISCOVERY_NEGATIVE_TTL = 300.0
COMMAND_DEADLINE_SECONDS = 12.0
_MAX_FAILED_ROOT_LOOKUPS = 32
_DISALLOWED_ROOT_SEGMENTS = frozenset(
    {"auth", "login", "logout", "home", "welcome", "settings", "wizard"}
)


def _effective_port(parts: SplitResult) -> int | None:
    if parts.port is not None:
        return parts.port
    scheme = parts.scheme.lower()
    if scheme == "http":
        return 80
    if scheme == "https":
        return 443
    return None


def _validate_root_redirect(base_url: str, raw_location: str) -> tuple[str | None, str | None]:
    """Validate a 3xx Location header as a safe same-origin Tautulli HTTP root.

    Returns ``(candidate_url, None)`` when valid, or ``(None, reason)`` when rejected.
    """
    location = (raw_location or "").strip()
    if not location:
        return None, "empty location header"
    if "\r" in location or "\n" in location:
        return None, "invalid control characters in location"
    if "?" in location or "#" in location:
        return None, "redirect contains query or fragment"

    normalized_base = base_url.rstrip("/")
    base_parts = urlsplit(normalized_base)
    base_scheme = base_parts.scheme.lower()
    base_host = (base_parts.hostname or "").lower()
    try:
        base_port = _effective_port(base_parts)
    except ValueError:
        return None, "invalid configured base_url port"
    if base_scheme not in {"http", "https"} or not base_host or base_port is None:
        return None, "unsupported configured base_url origin"

    resolved = urljoin(f"{normalized_base}/", location)
    target_parts = urlsplit(resolved)
    if target_parts.query or target_parts.fragment:
        return None, "redirect contains query or fragment"

    target_scheme = target_parts.scheme.lower()
    target_host = (target_parts.hostname or "").lower()
    try:
        target_port = _effective_port(target_parts)
    except ValueError:
        return None, "invalid redirect port"

    if (
        target_scheme != base_scheme
        or target_host != base_host
        or target_port != base_port
        or target_parts.username != base_parts.username
        or target_parts.password != base_parts.password
    ):
        return None, "cross-origin redirect"

    base_path = base_parts.path.rstrip("/")
    target_path = target_parts.path.rstrip("/")
    if target_path == base_path:
        return None, "redirect points to same URL"

    segments = [seg.lower() for seg in target_path.split("/") if seg]
    if any(seg in _DISALLOWED_ROOT_SEGMENTS for seg in segments):
        return None, "redirect points to Web UI route"

    candidate = urlunsplit((base_parts.scheme, base_parts.netloc, target_path, "", "")).rstrip("/")
    if not candidate or candidate == normalized_base:
        return None, "redirect points to same URL"
    return candidate, None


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


def derive_server_load(activity: dict | None) -> dict:
    """Compute anonymised server-wide load metrics from a Tautulli activity payload.

    Privacy is enforced here, in code, rather than by asking the model nicely:
    no username or title is present in the returned structure.
    """
    payload = activity if isinstance(activity, dict) else {}
    sessions = payload.get("sessions") or []

    transcoding = sum(
        1 for s in sessions
        if (s.get("transcode_decision") or "").lower() == "transcode"
    )
    buffering = sum(1 for s in sessions if (s.get("state") or "").lower() == "buffering")
    paused = sum(1 for s in sessions if (s.get("state") or "").lower() == "paused")

    total_kbps = _to_int(payload.get("total_bandwidth"))

    return {
        "stream_count": _to_int(payload.get("stream_count"), len(sessions)),
        "transcode_count": transcoding,
        "direct_play_count": _to_int(payload.get("stream_count_direct_play")),
        "direct_stream_count": _to_int(payload.get("stream_count_direct_stream")),
        "buffering_count": buffering,
        "paused_count": paused,
        "total_bandwidth_mbps": round(total_kbps / 1000, 1),
        "lan_bandwidth_mbps": round(_to_int(payload.get("lan_bandwidth")) / 1000, 1),
        "wan_bandwidth_mbps": round(_to_int(payload.get("wan_bandwidth")) / 1000, 1),
        # A rough load signal so the agent can say "the server is busy"
        # without inventing a number.
        "load": (
            "heavy" if transcoding >= 3 or buffering > 0
            else "moderate" if len(sessions) >= 4 or transcoding >= 1
            else "light"
        ),
    }


class TautulliClient(ServiceClient):
    name = "tautulli"

    def __init__(self) -> None:
        super().__init__(settings.tautulli_url)
        self.api_key = settings.tautulli_api_key
        self._root_lock = asyncio.Lock()
        self._failed_root_lookups: dict[str, float] = {}
        self._root_discovery_negative_ttl: float = ROOT_DISCOVERY_NEGATIVE_TTL

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)

    def _is_root_discovery_negatively_cached(self, base_url: str) -> bool:
        failed_at = self._failed_root_lookups.get(base_url)
        if failed_at is None:
            return False
        if time.monotonic() - failed_at < self._root_discovery_negative_ttl:
            return True
        self._failed_root_lookups.pop(base_url, None)
        return False

    def _record_failed_root_discovery(self, base_url: str) -> None:
        now = time.monotonic()
        self._failed_root_lookups[base_url] = now
        if len(self._failed_root_lookups) > _MAX_FAILED_ROOT_LOOKUPS:
            expired = [
                key
                for key, ts in self._failed_root_lookups.items()
                if now - ts >= self._root_discovery_negative_ttl
            ]
            for key in expired:
                self._failed_root_lookups.pop(key, None)
            if len(self._failed_root_lookups) > _MAX_FAILED_ROOT_LOOKUPS:
                oldest = min(self._failed_root_lookups, key=self._failed_root_lookups.__getitem__)
                self._failed_root_lookups.pop(oldest, None)

    async def _discover_http_root_locked(
        self,
        failed_base_url: str | None = None,
        *,
        deadline: float | None = None,
    ) -> str | None:
        try:
            base = self._require().rstrip("/")
        except (NotConfigured, ServiceMaintenanceError):
            return None

        normalized_failed = failed_base_url.rstrip("/") if failed_base_url is not None else None
        if normalized_failed is not None and base != normalized_failed:
            return base

        if self._is_root_discovery_negatively_cached(base):
            return None

        if deadline is not None and deadline - time.monotonic() <= 0:
            log.debug("HTTP root discovery for Tautulli skipped: command deadline exceeded")
            return None

        try:
            resp = await self._send(
                "GET",
                base,
                follow_redirects=False,
                deadline=deadline,
                max_attempts=1,
            )
        except (CircuitBreakerOpenError, ServiceMaintenanceError) as exc:
            log.debug(
                "HTTP root discovery for Tautulli skipped: %s",
                redact_secrets(str(exc)),
            )
            return None
        except (httpx.HTTPError, IntegrationError) as exc:
            log.debug(
                "HTTP root discovery for Tautulli failed: %s",
                redact_secrets(str(exc)),
            )
            self._record_failed_root_discovery(base)
            return None

        if resp.status_code in (301, 302, 303, 307, 308) and "location" in resp.headers:
            raw_location = resp.headers["location"]
            candidate, reason = _validate_root_redirect(base, raw_location)
            if candidate:
                return candidate
            log.warning(
                "Rejected Tautulli HTTP root redirect from %s to %s (%s)",
                redact_secrets(base),
                redact_secrets(raw_location),
                reason,
            )

        self._record_failed_root_discovery(base)
        return None

    async def _try_discover_http_root(
        self,
        failed_base_url: str | None = None,
        *,
        deadline: float | None = None,
    ) -> str | None:
        """Probe the configured base URL for a same-origin HTTP root redirect.

        Returns a validated candidate base URL without mutating ``self.base_url``
        so callers can verify ``/api/v2`` before committing the new root.
        """
        async with self._root_lock:
            return await self._discover_http_root_locked(
                failed_base_url,
                deadline=deadline,
            )

    async def _retry_command_after_root_discovery(
        self,
        failed_base_url: str | None,
        query_params: dict[str, Any],
        original_exc: IntegrationError,
        *,
        deadline: float | None = None,
    ) -> Any:
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise original_exc
            try:
                async with asyncio.timeout(remaining):
                    await self._root_lock.acquire()
            except TimeoutError as timeout_exc:
                raise original_exc from timeout_exc
        else:
            await self._root_lock.acquire()

        try:
            if deadline is not None and deadline - time.monotonic() <= 0:
                raise original_exc

            current_base = self.base_url.rstrip("/") if self.base_url else None
            if not current_base:
                raise original_exc

            normalized_failed = failed_base_url.rstrip("/") if failed_base_url is not None else None
            if normalized_failed is not None and current_base != normalized_failed:
                already_updated = True
                candidate = current_base
            else:
                already_updated = False
                candidate = await self._discover_http_root_locked(
                    normalized_failed,
                    deadline=deadline,
                )
                if not candidate:
                    raise original_exc

            if not already_updated:
                if deadline is not None and deadline - time.monotonic() <= 0:
                    raise original_exc
                try:
                    payload = await self.get(
                        "/api/v2",
                        params=query_params,
                        base_url=candidate,
                        deadline=deadline,
                        max_attempts=1,
                    )
                except (ServiceMaintenanceError, CircuitBreakerOpenError):
                    raise
                except IntegrationError as verify_exc:
                    self._record_failed_root_discovery(current_base)
                    log.warning(
                        "Rejected Tautulli HTTP root candidate %s after /api/v2 verification failed: %s",
                        redact_secrets(candidate),
                        redact_secrets(str(verify_exc)),
                    )
                    raise original_exc from verify_exc

                if not (isinstance(payload, dict) and isinstance(payload.get("response"), dict)):
                    self._record_failed_root_discovery(current_base)
                    log.warning(
                        "Rejected Tautulli HTTP root candidate %s: /api/v2 did not return a Tautulli response",
                        redact_secrets(candidate),
                    )
                    raise original_exc

                log.info(
                    "Discovered Tautulli HTTP root: %s -> %s",
                    redact_secrets(current_base),
                    redact_secrets(candidate),
                )
                self.base_url = candidate
                self._failed_root_lookups.pop(candidate, None)
                return payload
        finally:
            self._root_lock.release()

        if deadline is not None and deadline - time.monotonic() <= 0:
            raise original_exc
        return await self.get(
            "/api/v2",
            params=query_params,
            deadline=deadline,
            max_attempts=1,
        )

    async def command(self, cmd: str, **params: Any) -> Any:
        """Call a Tautulli API v2 command and unwrap its envelope."""
        query_params = {"apikey": self.api_key, "cmd": cmd, **params}
        failed_base_url = self.base_url
        deadline = time.monotonic() + COMMAND_DEADLINE_SECONDS
        try:
            payload = await self.get("/api/v2", params=query_params, deadline=deadline)
        except IntegrationError as exc:
            if exc.status_code == 404:
                payload = await self._retry_command_after_root_discovery(
                    failed_base_url,
                    query_params,
                    exc,
                    deadline=deadline,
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

    async def get_activity_snapshot(
        self,
        *,
        tautulli_user_id: str | None = None,
        include_sessions: bool = True,
        include_identity: bool = True,
    ) -> dict[str, Any]:
        """Fetch Tautulli activity once and derive both ``server_load`` and ``sessions``.

        - When ``include_sessions`` is False, ``sessions`` is omitted so
          non-admin privacy boundaries remain intact.
        - When ``tautulli_user_id`` is provided, ``sessions`` is filtered to
          that caller's sessions only.
        """
        activity = await self.get_activity() or {}
        snapshot: dict[str, Any] = {
            "server_load": derive_server_load(activity),
        }
        if include_sessions:
            raw_sessions = activity.get("sessions") or []
            if tautulli_user_id is not None:
                uid = str(tautulli_user_id)
                raw_sessions = [s for s in raw_sessions if str(s.get("user_id")) == uid]
            snapshot["sessions"] = [
                normalise_session(s, include_identity=include_identity)
                for s in raw_sessions
            ]
        return snapshot

    async def get_server_load(self) -> dict:
        """Anonymised server-wide load.

        Privacy is enforced here, in code, rather than by asking the model
        nicely: no username or title is present in the returned structure, so
        there is nothing for the agent to leak even if it were coaxed to try.
        """
        activity = await self.get_activity()
        return derive_server_load(activity)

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
