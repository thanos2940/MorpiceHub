"""Discord incoming webhook — how the agent reaches the server owner.

Escalations carry the user's live diagnostics, so a report arrives as
"Nikos, buffering, 4K→1080p transcode at 0.7x, 6 streams active" rather than
"plex is broken".
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from app.config import settings
from app.integrations.base import (
    EXTERNAL_PROBE_TIMEOUT,
    IntegrationError,
    NotConfigured,
    ServiceClient,
    ServiceMaintenanceError,
    format_transport_error,
    is_service_in_maintenance,
)
from app.redaction import sanitize_error_message

log = logging.getLogger(__name__)

COLOUR_PROBLEM = 0xE5493F
COLOUR_DEGRADED = 0xE8A33D
COLOUR_INFO = 0x4C8BF5
COLOUR_OK = 0x34C759

_SEVERITY_COLOURS = {
    "problem": COLOUR_PROBLEM,
    "degraded": COLOUR_DEGRADED,
    "ok": COLOUR_INFO,
}


def _truncate(value: str, limit: int) -> str:
    return value if len(value) <= limit else value[: limit - 1] + "…"


class DiscordClient(ServiceClient):
    name = "discord"

    def __init__(self) -> None:
        # The webhook URL is a full endpoint, not a base + path.
        super().__init__(None)
        self.webhook_url = settings.discord_webhook_url

    @property
    def configured(self) -> bool:
        return bool(self.webhook_url)

    def _require_webhook(self) -> str:
        if not self.webhook_url:
            raise NotConfigured(self.name)
        if is_service_in_maintenance(self.name):
            raise ServiceMaintenanceError(self.name)
        return self.webhook_url

    async def _request_webhook(self, method: str, **kwargs: Any) -> httpx.Response:
        webhook_url = self._require_webhook()
        try:
            response = await self._send(method, webhook_url, **kwargs)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise IntegrationError(self.name, format_transport_error(exc)) from exc

        if response.status_code >= 400:
            detail = sanitize_error_message(response.text[:4000])
            msg = (
                f"HTTP {response.status_code}: {detail}"
                if detail
                else f"HTTP {response.status_code}"
            )
            raise IntegrationError(
                self.name,
                msg,
                status_code=response.status_code,
            )
        return response

    async def healthcheck(self) -> Any:
        # GET on a webhook URL returns its metadata without posting anything.
        return await self._request_webhook(
            "GET",
            timeout=EXTERNAL_PROBE_TIMEOUT,
            max_attempts=1,
        )

    async def send_escalation(
        self,
        *,
        username: str,
        summary: str,
        severity: str = "ok",
        diagnostics: dict | None = None,
        transcript: str | None = None,
        subtitle_context: dict | None = None,
    ) -> str | None:
        """Post an escalation embed. Returns the Discord message id."""
        self._require_webhook()

        fields: list[dict[str, Any]] = []

        if subtitle_context:
            title_line = str(subtitle_context.get("title") or "Unknown")
            if subtitle_context.get("year"):
                title_line += f" ({subtitle_context['year']})"
            if subtitle_context.get("scope"):
                title_line += f" — {subtitle_context['scope']}"
            fields.append({"name": "Subtitle Title", "value": _truncate(title_line, 1024), "inline": False})

            omnisub_ids = subtitle_context.get("omnisub_ids") or (
                [subtitle_context["omnisub_id"]] if subtitle_context.get("omnisub_id") else []
            )
            id_text = ", ".join(str(i) for i in omnisub_ids) if omnisub_ids else "—"
            status_val = f"**{subtitle_context.get('status', '?')}** · OmniSub ID: `{id_text}`"
            fields.append({"name": "Status & Request ID", "value": _truncate(status_val, 1024), "inline": False})

            if eps := subtitle_context.get("episodes"):
                ep_lines = ", ".join(str(e) for e in eps[:20])
                if len(eps) > 20:
                    ep_lines += f" (+{len(eps) - 20} more)"
                fields.append({"name": "Episodes", "value": _truncate(ep_lines, 1024), "inline": False})

            if err := subtitle_context.get("error"):
                fields.append({"name": "Error", "value": _truncate(str(err), 1024), "inline": False})

            if logs := subtitle_context.get("logs"):
                log_text = "\n".join(str(line) for line in logs[-8:])
                fields.append({"name": "Recent Logs", "value": _truncate(f"```\n{log_text}\n```", 1024), "inline": False})

        if diagnostics:
            for session in diagnostics.get("sessions", [])[:2]:
                diagnosis = session.get("diagnosis") or {}
                reasons = "\n".join(f"• {r}" for r in diagnosis.get("reasons", [])) or "—"
                fields.append(
                    {
                        "name": _truncate(
                            f"▶ {session.get('title', 'Stream')} "
                            f"({session.get('player', 'unknown player')})",
                            256,
                        ),
                        "value": _truncate(
                            f"**{diagnosis.get('decision', '?')}** · "
                            f"{session.get('source_resolution', '?')} → "
                            f"{session.get('stream_resolution', '?')} · "
                            f"{session.get('bandwidth_kbps', 0) / 1000:.1f} Mbps · "
                            f"{session.get('location', '?')}\n{reasons}",
                            1024,
                        ),
                        "inline": False,
                    }
                )

            load = diagnostics.get("server_load")
            if load:
                fields.append(
                    {
                        "name": "Server load",
                        "value": (
                            f"{load.get('stream_count', 0)} streams · "
                            f"{load.get('transcode_count', 0)} transcoding · "
                            f"{load.get('total_bandwidth_mbps', 0)} Mbps · "
                            f"{load.get('load', '?')}"
                        ),
                        "inline": False,
                    }
                )

        if not subtitle_context and (not diagnostics or not diagnostics.get("sessions")):
            fields.append(
                {"name": "Active stream", "value": "None at the time of report", "inline": False}
            )

        if transcript:
            fields.append(
                {
                    "name": "Conversation",
                    "value": _truncate(transcript, 1024),
                    "inline": False,
                }
            )

        embed = {
            "title": _truncate(f"Help request from {username}", 256),
            "description": _truncate(summary, 4096),
            "color": _SEVERITY_COLOURS.get(severity, COLOUR_INFO),
            "fields": fields[:25],
            "footer": {"text": settings.app_name},
        }

        response = await self._request_webhook(
            "POST",
            params={"wait": "true"},
            json={"embeds": [embed], "username": settings.app_name},
        )

        try:
            return (response.json() or {}).get("id")
        except ValueError:
            return None

    async def send_watchdog_alert(
        self,
        *,
        title: str,
        description: str,
        fields: list[dict[str, Any]] | None = None,
        severity: str = "problem",
    ) -> None:
        """Post a lightweight service health or disk warning embed to Discord."""
        self._require_webhook()

        color = (
            COLOUR_OK
            if severity == "ok"
            else _SEVERITY_COLOURS.get(severity, COLOUR_PROBLEM)
        )
        embed: dict[str, Any] = {
            "title": _truncate(title, 256),
            "description": _truncate(description, 4096),
            "color": color,
            "fields": (fields or [])[:25],
            "footer": {"text": f"{settings.app_name} Watchdog"},
        }
        await self._request_webhook(
            "POST",
            json={"embeds": [embed], "username": settings.app_name},
        )


discord = DiscordClient()
