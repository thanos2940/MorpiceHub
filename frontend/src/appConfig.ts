import { useEffect, useState } from "react";

import type { AppConfig } from "./api";
import { config as fetchConfig } from "./api/config";

/**
 * Server-provided bits the UI needs before it can address anyone by name.
 *
 * The defaults matter: every screen that mentions the owner renders before the
 * fetch resolves, and "the server owner" is a worse thing to flash at someone
 * than the name they already know.
 */
const DEFAULTS: AppConfig = {
  app_name: "MorpiceHub",
  owner_name: "Thanos",
  discord_invite_url: null,
  discord_configured: false,
  default_locale: "el",
};

// One request per page load, shared by every caller.
let pending: Promise<AppConfig> | null = null;
let resolved: AppConfig | null = null;

export function useAppConfig(): AppConfig {
  const [config, setConfig] = useState<AppConfig>(resolved ?? DEFAULTS);

  useEffect(() => {
    if (resolved) return;
    pending ??= fetchConfig();
    let active = true;
    void pending
      .then((value) => {
        resolved = { ...DEFAULTS, ...value };
        if (active) setConfig(resolved);
      })
      .catch(() => {
        // A missing config is not worth a visible error — the defaults hold.
        pending = null;
      });
    return () => {
      active = false;
    };
  }, []);

  return config;
}
