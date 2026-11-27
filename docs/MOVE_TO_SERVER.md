# Moving MorpiceHub to the server (Windows)

Target: `192.168.2.166`, the machine already running Plex, Tautulli, Radarr, Sonarr,
qBittorrent and Pulsarr.

---

## Why it moves cleanly

- **Integration URLs already use the LAN IP** (`http://192.168.2.166:8181/tautulli` and so on).
  They resolve the same from the server itself, so nothing needs rewriting. Switching them to
  `localhost` would shave a hop but gains little and risks typos.
- **The app binds `0.0.0.0`** (`settings.host`), so it listens on every interface.
- **Paths in `.env` are relative** (`data`, `content`, `frontend/dist`) and resolved against the
  repo root derived from `config.py`'s own location — *not* the working directory. Copy the folder
  anywhere and it still starts. Absolute paths are still honoured if you ever want them.

## The one setting that breaks everything if wrong

```
PUBLIC_URL=http://192.168.2.166:2940
```

This is the address Plex sends users back to after they approve sign-in
(`build_auth_url(..., f"{public_url}/auth/callback")`). If it says `localhost`, every phone is
redirected to **its own** localhost and login never completes — with no error message. It fails
the same way for everyone except a browser running on the server itself.

Change it whenever the address people type changes: a hostname, a reverse proxy, a domain.

---

## Move checklist

1. **Stop the app on the PC.** Not optional — see the database note below.

2. **Copy the whole folder** to the server, e.g. `C:\MorpiceHub`.

   Include `data\morpicehub.db` **and `morpicehub.db-wal` and `morpicehub.db-shm`.** SQLite runs
   in WAL mode: recent conversations, requests and escalations live in the `-wal` file until a
   checkpoint. Copying only the `.db` silently loses them. Copying while the app runs can capture
   a torn state.

   You can skip `.venv\` and `frontend\node_modules\` — both are rebuilt below and are large.

3. **Keep `SESSION_SECRET` byte-identical.** The session-cookie signing key *and* the Plex-token
   encryption key are both derived from it (`security.py`, via HKDF). Change it and every stored
   Plex token becomes undecryptable — everyone must sign in again, and requests break until they
   do.

4. **Recreate the environment** on the server:

   ```
   cd C:\MorpiceHub
   python -m venv .venv
   .venv\Scripts\pip install -e backend
   ```

5. **Build the web app** (the Python side serves it from `frontend\dist`):

   ```
   cd frontend
   npm install
   npm run build
   ```

6. **Check the integrations resolve from the server:**

   ```
   .venv\Scripts\python scripts\check_integrations.py
   ```

7. **Run the setup script from an elevated PowerShell.** It opens the firewall port and registers
   a boot-start task, and warns if `PUBLIC_URL` still points at localhost:

   ```
   powershell -ExecutionPolicy Bypass -File scripts\setup_windows_server.ps1
   ```

8. **Start it and confirm from a phone:**

   ```
   Start-ScheduledTask -TaskName MorpiceHub
   ```

   Then open `http://192.168.2.166:2940` on a phone — **not** on the server. Signing in from
   another device is the only test that proves `PUBLIC_URL` is right.

---

## Running it

| | |
|---|---|
| Unattended / at boot | `MorpiceHub-Server.bat` via the scheduled task |
| Interactive, with live logs and start/stop buttons | `MorpiceHub.bat` (the tkinter Control Center) |
| Logs | `logs\server.log` |
| Start / stop | `Start-ScheduledTask -TaskName MorpiceHub` / `Stop-ScheduledTask -TaskName MorpiceHub` |

**The Control Center cannot be the boot service.** It is a tkinter window and needs an interactive
desktop session, so it will not run before anyone logs in. That is what the headless launcher is
for.

---

## Settings changed for the move

| Setting | Was | Now | Why |
|---|---|---|---|
| `PUBLIC_URL` | `http://localhost:2940` | `http://192.168.2.166:2940` | Plex sign-in redirect |
| `DEBUG` | `true` | `false` | `true` exposes `/api/docs` and `/api/openapi.json` |
| `DATA_DIR` etc. | absolute `P:/Projects/...` | relative | so the folder can move |
| `RATE_LIMIT_MESSAGES_PER_HOUR` | `0` (off) | `40` | real users now spend a paid Gemini quota — tune to taste |

---

## If something is wrong

**Works on the server, not from a phone** — firewall. Confirm the rule exists:
`Get-NetFirewallRule -DisplayName "MorpiceHub (2940)"`. Note it is scoped to the **Private**
profile; if the server's network is classified Public, Windows still blocks it. Check with
`Get-NetConnectionProfile`.

**Sign-in opens Plex, approves, then hangs** — `PUBLIC_URL`. See above.

**Page loads but is blank** — `frontend\dist` was not built. `main.py` logs
`Static dir ... missing; serving API only` at startup.

**Everyone is logged out and requests fail** — `SESSION_SECRET` changed.

**An integration shows as down** — run `scripts\check_integrations.py` on the *server*. A service
bound to `127.0.0.1` on that machine is reachable from the server but was not from the PC, and the
reverse is also possible.
