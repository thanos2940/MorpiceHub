"""Application configuration, loaded from environment / .env."""

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

# The repo root, derived from this file rather than the working directory, so
# the app can be started from anywhere.
REPO_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # --- Core ---------------------------------------------------------------
    app_name: str = "MorpiceHub"
    host: str = "0.0.0.0"
    port: int = 2940
    public_url: str = "http://localhost:2940"
    session_secret: str = "insecure-development-secret"
    debug: bool = False
    default_locale: str = "el"

    # Relative values are resolved against the repo root (see model_post_init),
    # which is what lets the whole folder be copied to another machine without
    # editing absolute paths out of .env.
    data_dir: Path = Path("data")
    static_dir: Path = Path("frontend/dist")
    content_dir: Path = Path("content")

    # --- Plex ---------------------------------------------------------------
    plex_url: str | None = None
    plex_token: str | None = None
    plex_machine_id: str | None = None
    admin_plex_user_id: str | None = None

    # --- Tautulli -----------------------------------------------------------
    tautulli_url: str | None = None
    tautulli_api_key: str | None = None

    # --- Radarr / Sonarr ----------------------------------------------------
    radarr_url: str | None = None
    radarr_api_key: str | None = None
    sonarr_url: str | None = None
    sonarr_api_key: str | None = None

    # --- Pulsarr ------------------------------------------------------------
    pulsarr_url: str | None = None
    pulsarr_api_key: str | None = None

    # --- qBittorrent --------------------------------------------------------
    qbittorrent_url: str | None = None
    qbittorrent_username: str | None = None
    qbittorrent_password: str | None = None

    # --- Omnisub ------------------------------------------------------------
    # The owner's subtitle translator. Its API key is the one shown in Omnisub
    # under Settings -> Security (sent as X-Api-Key).
    omnisub_url: str | None = None
    omnisub_api_key: str | None = None
    # The language users here ask for. ISO 639-1.
    omnisub_language: str = "el"
    # There is no per-user cap on subtitle requests (owner's decision,
    # 2026-10-31): Omnisub's own daily model quota is the limit, and the hub
    # shows each episode's real state when that quota pauses the work.
    # Seconds between checks on subtitle requests that are still in progress.
    subtitle_poll_interval: int = 90

    # --- Maintainerr --------------------------------------------------------
    maintainerr_url: str | None = None

    # --- Discord ------------------------------------------------------------
    discord_webhook_url: str | None = None
    # Name the assistant and the UI use when telling someone who to contact.
    owner_display_name: str = "Thanos"

    # --- Web Push -----------------------------------------------------------
    # Keys are generated automatically (data/vapid_private_key.pem). The
    # subject is the contact push services see; defaults to PUBLIC_URL when
    # that is https. Apple requires one.
    vapid_subject: str | None = None
    # Seconds between checks for requests that have landed on the server.
    push_ready_poll_interval: int = 300

    # --- Gemini -------------------------------------------------------------
    gemini_api_key: str | None = None
    gemini_model: str = "gemini-3.5-flash-lite"
    gemini_fallback_model: str = "gemini-3.1-flash-lite"
    gemini_base_url: str = "https://generativelanguage.googleapis.com/v1"
    gemini_thinking_level: str = "low"
    gemini_enable_google_search: bool = True
    gemini_google_search_incompat_ttl: int = 3600
    gemini_rpm_limit: int = 12  # global token bucket per model (0 disables pacing)
    gemini_rate_limit_max_wait: float = 20.0  # max seconds to queue for a token
    gemini_rate_limit_cooldown: float = 15.0  # short cooldown (s) on 429 without Retry-After
    gemini_rate_limit_backoff_base: float = 1.0  # base delay (s) for 429 backoff with jitter
    gemini_rate_limit_backoff_max: float = 8.0  # cap (s) for 429 backoff delay

    # --- Email / Onboarding & Watchdog -------------------------------------
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_password: str | None = None
    smtp_from: str | None = None
    smtp_from_name: str | None = None
    smtp_use_tls: bool = True
    welcome_template_path: Path | None = None
    watchdog_disk_thresholds: str = r"C:\:10:12,F:\:50:60"
    watchdog_disk_paths: str = ""
    watchdog_local_services: str | None = None

    # --- Guardrails ---------------------------------------------------------
    rate_limit_messages_per_hour: int = 0  # 0 disables user message rate limiting
    circuit_breaker_threshold: int = 5
    circuit_breaker_cooldown: int = 300
    lan_circuit_breaker_threshold: int = 3
    lan_circuit_breaker_cooldown: int = 60

    # --- Auto-Update (GitHub Releases) --------------------------------------
    auto_update_enabled: bool = True
    auto_update_repo: str = "thanos2940/MorpiceHub"
    auto_update_token: str | None = None
    auto_update_check_interval: int = 300
    auto_update_include_prereleases: bool = False
    auto_update_task_name: str = "MorpiceHub"

    def model_post_init(self, __context: object) -> None:
        """Anchor relative paths to the repo, not to the current directory.

        An absolute path in .env is respected as-is; anything relative follows
        the installation. Without this, the app only starts when launched from
        one specific working directory.
        """
        for field in ("data_dir", "static_dir", "content_dir"):
            value: Path = getattr(self, field)
            if not value.is_absolute():
                object.__setattr__(self, field, (REPO_ROOT / value).resolve())

    # --- Derived ------------------------------------------------------------
    @property
    def database_url(self) -> str:
        return f"sqlite:///{self.data_dir / 'morpicehub.db'}"

    @property
    def cookie_secure(self) -> bool:
        """Only send the session cookie over HTTPS when we're served over it."""
        return self.public_url.startswith("https://")

    @property
    def url_prefix(self) -> str:
        """Subpath prefix derived from public_url (e.g. '/hub' from 'https://morpice.ddns.net/hub')."""
        try:
            from urllib.parse import urlparse
            path = urlparse(self.public_url).path.rstrip("/")
            return path if path else ""
        except Exception:
            return ""

    def integration_status(self) -> dict[str, bool]:
        """Which integrations are configured. Drives /api/health and the admin panel."""
        return {
            "plex": bool(self.plex_url and self.plex_token),
            "tautulli": bool(self.tautulli_url and self.tautulli_api_key),
            "radarr": bool(self.radarr_url and self.radarr_api_key),
            "sonarr": bool(self.sonarr_url and self.sonarr_api_key),
            "pulsarr": bool(self.pulsarr_url and self.pulsarr_api_key),
            "qbittorrent": bool(self.qbittorrent_url),
            "omnisub": bool(self.omnisub_url),
            "maintainerr": bool(self.maintainerr_url),
            "discord": bool(self.discord_webhook_url),
            "gemini": bool(self.gemini_api_key),
        }


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
