"""Fetch PLEX_MACHINE_ID and ADMIN_PLEX_USER_ID and print them as .env lines.

Usage:
    python scripts/plex_ids.py http://192.168.1.50:32400 YOUR_PLEX_TOKEN

Find your token in Plex Web: any movie -> ... -> Get Info -> View XML.
The URL of the tab that opens ends with ?X-Plex-Token=<token>.

Only stdlib, so it runs without installing anything.
"""

from __future__ import annotations

import json
import ssl
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET


def fetch(url: str, headers: dict[str, str], timeout: float = 10.0) -> bytes:
    request = urllib.request.Request(url, headers=headers)
    # Plex servers commonly use a self-signed cert on their .direct hostname.
    context = ssl.create_default_context()
    if url.startswith("https://") and ".plex.direct" in url:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    with urllib.request.urlopen(request, timeout=timeout, context=context) as response:
        return response.read()


def get_machine_id(plex_url: str, token: str) -> str:
    """Read machineIdentifier from the server's /identity endpoint."""
    url = f"{plex_url.rstrip('/')}/identity"
    body = fetch(url, {"X-Plex-Token": token, "Accept": "application/json"})

    # /identity answers JSON when asked, but older builds always return XML.
    try:
        payload = json.loads(body)
        identifier = (payload.get("MediaContainer") or {}).get("machineIdentifier")
        if identifier:
            return identifier
    except (ValueError, AttributeError):
        pass

    root = ET.fromstring(body.decode("utf-8", "replace"))
    identifier = root.attrib.get("machineIdentifier")
    if not identifier:
        raise RuntimeError("no machineIdentifier in the /identity response")
    return identifier


def get_account(token: str) -> dict:
    body = fetch(
        "https://plex.tv/api/v2/user",
        {
            "X-Plex-Token": token,
            "Accept": "application/json",
            "X-Plex-Client-Identifier": "morpicehub-setup",
            "X-Plex-Product": "MorpiceHub",
        },
    )
    return json.loads(body)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2

    plex_url, token = sys.argv[1], sys.argv[2]

    try:
        machine_id = get_machine_id(plex_url, token)
    except urllib.error.HTTPError as exc:
        print(f"! Could not reach {plex_url}/identity — HTTP {exc.code}")
        print("  Check the address, and that it is reachable from this machine.")
        return 1
    except Exception as exc:  # noqa: BLE001 - a setup script should explain, not trace
        print(f"! Could not read the machine identifier: {exc}")
        return 1

    try:
        account = get_account(token)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            print("! Plex rejected that token (401). Grab a fresh one from View XML.")
        else:
            print(f"! plex.tv returned HTTP {exc.code}")
        return 1
    except Exception as exc:  # noqa: BLE001
        print(f"! Could not read your Plex account: {exc}")
        return 1

    username = account.get("username") or account.get("title") or "?"
    print(f"\nSigned in as: {username}  <{account.get('email', '')}>\n")
    print("Add these to your .env:\n")
    print(f"PLEX_MACHINE_ID={machine_id}")
    print(f"ADMIN_PLEX_USER_ID={account.get('id')}")
    print()
    print("ADMIN_PLEX_USER_ID is what grants the Admin tab, so make sure the")
    print("account above is really you and not a managed/home user.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
