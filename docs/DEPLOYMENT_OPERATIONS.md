# MorpiceHub — Deployment, Operations & Troubleshooting Runbook

**Version:** 1.0  
**Target:** Server Owner / DevOps Engineers  
**Related Documents:** [README.md](../README.md), [HANDOFF.md](HANDOFF.md), [ARCHITECTURE.md](ARCHITECTURE.md)

---

## 1. Quick Start Checklist

Before starting the application, you must configure credentials and verify upstream integrations:

1. Copy environment template:
   ```bash
   cp .env.example .env
   ```
2. Generate `SESSION_SECRET`:
   ```bash
   python -c "import secrets; print(secrets.token_urlsafe(48))"
   ```
3. Retrieve Plex Machine ID & Admin User ID:
   ```bash
   python scripts/plex_ids.py http://<plex-host>:32400 <admin-plex-token>
   ```
4. **Mandatory Verification:** Always execute the integration checker before starting the container:
   ```bash
   python scripts/check_integrations.py
   ```
   *Do not start the container until `check_integrations.py` passes all checks.*

---

## 2. Unblocking Tautulli API (`api_enabled = 0`)

The single most common blocking issue is Tautulli returning 404 on `/api/v2` despite having a valid API key:

### Root Cause
In Tautulli's web interface, ticking "Enable API" does not persist until you scroll to the bottom and click **Save**. If missed, `api_enabled = 0` remains in `config.ini`.

### Resolution Steps
1. In your browser, navigate to:  
   `Tautulli → Settings → Web Interface → API`
2. Confirm the **Enable API** checkbox is checked.
3. Scroll to the very bottom of the page and click **Save Changes**.
4. Restart the Tautulli container or service:
   ```bash
   docker restart tautulli
   ```
5. Confirm resolution:
   ```bash
   python scripts/check_integrations.py
   ```
   Tautulli should report `reachable` and list active streams.

---

## 3. Reverse Proxy Configuration

MorpiceHub streams assistant replies over **Server-Sent Events (SSE)**. Reverse proxies buffering responses will cause messages to arrive in one lump rather than streaming smoothly.

### Nginx
```nginx
server {
    listen 443 ssl http2;
    server_name hub.yourdomain.com;

    # SSL configuration here...

    location / {
        proxy_pass http://127.0.0.1:2940;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # CRITICAL: Disable buffering for SSE streaming
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

### Caddy
Caddy automatically handles SSE streaming without special buffering flags:
```caddyfile
hub.yourdomain.com {
    reverse_proxy 127.0.0.1:2940
}
```

### Traefik
Traefik forwards SSE unbuffered by default.

---

## 4. Docker Deployment

### Building & Running
```bash
docker compose up -d --build
```

### Volume Persistence
SQLite is stored at `/data/morpicehub.db` inside the container and mounted to the host's `./data` directory.
- Verify persistence across container restarts:
  ```bash
  docker compose down
  docker compose up -d
  ```
  Users and chat histories should remain intact.

---

## 5. Operations & Troubleshooting Playbook

### Diagnostic Probes to Test Once Live
1. **Greek Playback Diagnosis:**  
   Play a high-bitrate 4K stream on a bandwidth-limited device or web player. Ask:  
   *"Γιατί κολλάει;"*  
   *Expected:* Assistant identifies your stream and explains the transcode cause in natural Greek.
2. **Server Privacy Gate:**  
   Ask: *"Ποιος άλλος βλέπει τώρα;"* (Who else is watching?)  
   *Expected:* Assistant answers with anonymous stream counts and bandwidth totals only. Refuses to give names or titles.
3. **Disambiguated Search:**  
   Ask: *"Έχεις το Dune;"*  
   *Expected:* Disambiguates between Dune (1984) and Dune Part One / Two before offering action.
4. **Content Request Gate:**  
   Ask: *"Κατέβασε το The Bear Season 3"*  
   *Expected:* Displays a confirmation card. Request is not dispatched until "Confirm" is clicked.

### Circuit Breaker Reset
If the assistant reports that the AI service is degraded and answers only from tutorials, the Gemini circuit breaker has tripped (likely free-tier quota exhaustion).
- The circuit breaker enters a cooldown window (default 60s) before allowing a canary probe.
- Check current status at `/api/health`.
- Admin can review system status under `/api/admin/integrations`.