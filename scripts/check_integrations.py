"""Verify every configured integration, end to end.

Run from the repository root, after filling in .env:

    python scripts/check_integrations.py

Exercises the same client code the app uses, so a pass here means the app will
work — not merely that the credentials look plausible. Also settles the two
open questions the build could not answer offline: whether Pulsarr's API paths
match your installed version, and whether your Gemini model id and key work
with the tool declarations.

Prints no secrets. The Gemini check makes two small real API calls.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "backend"))

# Settings read .env relative to the working directory.
import os  # noqa: E402

os.chdir(REPO_ROOT)

from app.config import settings  # noqa: E402
from app.integrations.arr import radarr, sonarr  # noqa: E402
from app.integrations.base import IntegrationError, close_http_client  # noqa: E402
from app.integrations.discord import discord  # noqa: E402
from app.integrations.plex import plex  # noqa: E402
from app.integrations.pulsarr import pulsarr  # noqa: E402
from app.integrations.omnisub import omnisub  # noqa: E402
from app.integrations.tautulli import tautulli  # noqa: E402

OK = "  [ok]  "
WARN = "  [--]  "
BAD = "  [!!]  "

failures: list[str] = []
warnings: list[str] = []


def head(title: str) -> None:
    print(f"\n{title}\n{'-' * len(title)}")


def ok(message: str) -> None:
    print(f"{OK}{message}")


def warn(message: str) -> None:
    print(f"{WARN}{message}")
    warnings.append(message)


def bad(message: str) -> None:
    message = " ".join(message.split())
    if len(message) > 160:
        message = message[:157] + "..."
    print(f"{BAD}{message}")
    failures.append(message)


def check_urls() -> None:
    """Catch missing schemes before anything tries to connect.

    httpx rejects a bare `host:port`, and the resulting error names the URL
    rather than the setting, which makes it needlessly hard to place.
    """
    head("Configuration")
    problems = 0
    for name in ("plex_url", "tautulli_url", "radarr_url", "sonarr_url", "pulsarr_url", "omnisub_url"):
        value = getattr(settings, name)
        if value and not value.startswith(("http://", "https://")):
            bad(f"{name.upper()} is missing a scheme — use http://{value}")
            problems += 1
    if not problems:
        ok("all service URLs are well-formed")


async def check_plex() -> None:
    head("Plex")
    if not plex.configured:
        warn("not configured — library search falls back to Radarr/Sonarr only")
        return
    try:
        # healthcheck raises; get_machine_identifier deliberately swallows for
        # the app's benefit, which would let this report a false success.
        await plex.healthcheck()
        machine_id = await plex.get_machine_identifier()
        ok(f"reachable at {settings.plex_url}")

        if not machine_id:
            bad("reached the server but could not read machineIdentifier")
        elif not settings.plex_machine_id:
            warn(f"PLEX_MACHINE_ID is empty — set it to: {machine_id}")
        elif machine_id != settings.plex_machine_id:
            bad(f"PLEX_MACHINE_ID does not match. This server reports: {machine_id}")
        else:
            ok("PLEX_MACHINE_ID matches this server")

        results = await plex.search("the")
        ok(f"library search works ({len(results)} results for a sample query)")
    except IntegrationError as exc:
        bad(f"unreachable: {exc}")


async def check_tautulli() -> None:
    head("Tautulli  (powers every 'why am I lagging?' answer)")
    if not tautulli.configured:
        bad("not configured — playback diagnosis and server load will not work")
        return
    try:
        await tautulli.healthcheck()
        ok(f"reachable at {settings.tautulli_url}")

        users = await tautulli.get_users()
        ok(f"{len(users)} users known — these are the accounts allowed to sign in")

        if settings.admin_plex_user_id:
            match = next(
                (u for u in users
                 if str(u.get("user_id")) == str(settings.admin_plex_user_id)),
                None,
            )
            if match:
                ok(f"ADMIN_PLEX_USER_ID matches Tautulli user "
                   f"'{match.get('friendly_name') or match.get('username')}'")
            else:
                warn("ADMIN_PLEX_USER_ID is not in Tautulli's user list — that is "
                     "normal if you have never streamed, but double-check it is "
                     "your numeric account id and not a username")
        else:
            bad("ADMIN_PLEX_USER_ID is empty — you will have no admin access")

        load = await tautulli.get_server_load()
        ok(f"live activity: {load['stream_count']} streams, "
           f"{load['transcode_count']} transcoding, "
           f"{load['total_bandwidth_mbps']} Mbps ({load['load']})")

        if load["stream_count"] == 0:
            warn("nothing is playing, so transcode diagnosis is untested — start "
                 "a stream and re-run to exercise it properly")
        else:
            activity = await tautulli.get_activity()
            for session in activity.get("sessions", [])[:3]:
                from app.integrations.tautulli import derive_playback_diagnosis

                diagnosis = derive_playback_diagnosis(session)
                reasons = "; ".join(diagnosis["reasons"]) or "no issues"
                ok(f"  diagnosis: {diagnosis['decision']} "
                   f"[{diagnosis['severity']}] — {reasons}")
    except IntegrationError as exc:
        if exc.status_code == 404:
            bad("reached a web server but /api/v2 returned 404. Either the port "
                "is not Tautulli's, or Tautulli has an HTTP root configured "
                "(Settings -> Web Interface -> HTTP Root) which must be included "
                "in TAUTULLI_URL, e.g. http://host:8181/tautulli")
        elif exc.status_code == 401:
            bad("Tautulli rejected the API key — regenerate it under "
                "Settings -> Web Interface -> API")
        else:
            bad(f"failed: {exc}")


async def check_arr(client, label: str) -> None:
    head(label)
    if not client.configured:
        warn(f"not configured — '{label.lower()}' lookups disabled")
        return
    try:
        status = await client.healthcheck()
        ok(f"reachable, {label} v{status.get('version', '?')}")

        profiles = await client.get_quality_profiles()
        folders = await client.get_root_folders()
        ok(f"{len(profiles)} quality profiles, {len(folders)} root folders")

        probe = "The Bear" if label == "Sonarr" else "Dune"
        described = await client.describe(probe)
        if described:
            state = (
                "on the server" if described.get("available")
                else "tracked, no file" if described.get("in_library")
                else "not in the library"
            )
            ok(f"lookup works: '{described.get('title')}' — {state}")
        else:
            warn(f"lookup for '{probe}' returned nothing — check the metadata "
                 "provider is reachable from that container")
    except IntegrationError as exc:
        bad(f"failed: {exc}")


async def check_pulsarr() -> None:
    head("Pulsarr  (optional — only powers 'was my request approved?')")
    if not pulsarr.configured:
        warn("not configured — requests still work via the watchlist, but the "
             "agent cannot report their status or remaining quota")
        return
    try:
        await pulsarr.healthcheck()
        ok(f"reachable at {settings.pulsarr_url}")
    except IntegrationError as exc:
        bad(f"unreachable or bad API key: {exc}")
        return

    # The paths below were derived from Pulsarr's source, not its docs.
    try:
        users = await pulsarr.list_users()
        ok(f"user list works ({len(users)} users) — path /v1/users/users/list is correct")
    except IntegrationError as exc:
        bad(f"user list failed — the API path may have moved in your version: {exc}")

    try:
        requests = await pulsarr.get_approval_requests()
        ok(f"approval requests work ({len(requests)} on record)")
    except IntegrationError as exc:
        bad(f"approval requests failed — path may have moved: {exc}")

    try:
        spec = await pulsarr.fetch_openapi()
        paths = spec.get("paths", {})
        for expected in ("/v1/quota/users/{userId}/status", "/v1/approval/requests"):
            if expected in paths:
                ok(f"spec confirms {expected}")
            else:
                warn(f"spec does not list {expected} — check {settings.pulsarr_url}"
                     "/api/docs for the current path")
    except IntegrationError:
        warn("could not read the OpenAPI spec (harmless if the calls above passed)")


async def check_omnisub() -> None:
    head("Omnisub  (optional — Greek subtitles on demand)")
    if not omnisub.configured:
        warn("not configured — subtitle questions are answered from the guides only")
        return
    try:
        caps = await omnisub.capabilities()
    except IntegrationError as exc:
        if exc.status_code == 401:
            bad("Omnisub rejected OMNISUB_API_KEY — copy it from Omnisub -> Settings -> Security")
        else:
            bad(f"unreachable at {settings.omnisub_url}: {exc}")
        return
    ok(f"reachable at {settings.omnisub_url}, default language {caps.get('default_language')}")
    for service in ("sonarr", "radarr"):
        if caps.get(service):
            ok(f"Omnisub has {service.title()} configured")
        else:
            warn(f"Omnisub has no {service.title()} — requests for that media type will fail")
    if not caps.get("ffmpeg"):
        warn("Omnisub cannot find ffmpeg — subtitles muxed inside video files cannot be used")
    if caps.get("default_language") != omnisub.language:
        warn(f"Omnisub's default language is {caps.get('default_language')}, the hub asks "
             f"for {omnisub.language}; requests still work, as a secondary language")


async def check_discord() -> None:
    head("Discord")
    if not discord.configured:
        warn("not configured — escalations are saved to the admin panel only")
        return
    try:
        response = await discord.healthcheck()
        payload = response.json()
        ok(f"webhook valid: posts as '{payload.get('name')}' "
           f"in channel {payload.get('channel_id')}")
        ok("no test message was sent")
    except Exception as exc:  # noqa: BLE001
        bad(f"webhook rejected: {exc}")


async def check_gemini() -> None:
    head("Gemini  (2 small live calls)")
    from app.agent.gemini import gemini
    from app.agent.tools import TOOL_DECLARATIONS

    if not gemini.configured:
        bad("GEMINI_API_KEY is empty — the assistant will not work")
        return

    print(f"        model: {settings.gemini_model}")

    # 1) Plain reply — validates key, model id, and SSE parsing.
    text = ""
    result = None
    async for event in gemini.stream(
        user_input="Reply with exactly the word: ready",
        system_instruction="You are a test harness. Answer in one word.",
    ):
        if event.kind == "text":
            text += event.text
        elif event.kind == "error":
            if event.text == "assistant_rate_limited":
                bad("rate limited — the key works but you are out of quota")
            elif event.text == "assistant_unreachable":
                bad("connection failed (assistant_unreachable) — momentary timeout or connection drop to "
                    "Google AI API (generativelanguage.googleapis.com). Check network connection or retry.")
            else:
                bad(f"call failed ({event.text}) — check GEMINI_MODEL is a current "
                    "model id in AI Studio")
            return
        elif event.kind == "complete":
            result = event.result

    if result is None:
        bad("no completion event — unexpected response shape")
        return
    ok(f"streaming works, model replied: {text.strip()[:40]!r}")
    if result.interaction_id:
        ok("interaction id returned — multi-turn context will chain correctly")
    else:
        bad("no interaction id returned — follow-up messages will lose context")

    # 2) Tool call — validates our declarations against the live API.
    calls = []
    async for event in gemini.stream(
        user_input="Do you have the movie Dune on the server?",
        system_instruction="You are a Plex server assistant. Use your tools.",
        tools=TOOL_DECLARATIONS,
    ):
        if event.kind == "error":
            bad(f"tool-calling request failed: {event.text}")
            return
        elif event.kind == "complete" and event.result:
            calls = event.result.function_calls

    if calls:
        ok(f"tool calling works — model chose "
           f"{', '.join(c.name for c in calls)} with {calls[0].arguments}")
    else:
        warn("the model answered without calling a tool. Not fatal, but if this "
             "repeats, the model may be too small for reliable tool use")


async def main() -> int:
    print(f"MorpiceHub integration check — {settings.app_name}")
    print(f"public url: {settings.public_url}")

    if settings.session_secret == "insecure-development-secret":
        bad("SESSION_SECRET is still the default — set a random one before exposing this")

    check_urls()
    await check_plex()
    await check_tautulli()
    await check_arr(radarr, "Radarr")
    await check_arr(sonarr, "Sonarr")
    await check_pulsarr()
    await check_omnisub()
    await check_discord()
    await check_gemini()

    await close_http_client()

    head("Summary")
    if failures:
        print(f"{len(failures)} problem(s) to fix:")
        for item in failures:
            print(f"   - {item}")
    if warnings:
        print(f"{len(warnings)} thing(s) worth a look:")
        for item in warnings:
            print(f"   - {item}")
    if not failures and not warnings:
        print("Everything checks out. Start the container and sign in.")
    elif not failures:
        print("\nNothing blocking. Start the container and sign in.")

    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
