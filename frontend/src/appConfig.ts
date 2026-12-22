import { useEffect, useState } from "react";

import { api, type AppConfig } from "./api";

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

/**
 * Start `GET /api/config` eagerly during app boot so `useAppConfig()` can reuse
 * the in-flight promise or already-resolved payload without waiting for auth.
 */
export function prefetchAppConfig(): Promise<AppConfig | null> {
  if (resolved) return Promise.resolve(resolved);
  if (!pending) {
    const req = api
      .config()
      .then((value) => {
        resolved = { ...DEFAULTS, ...value };
        return resolved;
      })
      .catch((error) => {
        if (pending === req) pending = null;
        throw error;
      });
    pending = req;
  }
  return pending.catch(() => null);
}

/** Reset module-level config state (used by unit tests). */
export function resetAppConfigCache(): void {
  pending = null;
  resolved = null;
}

export function useAppConfig(): AppConfig {
  const [config, setConfig] = useState<AppConfig>(resolved ?? DEFAULTS);

  useEffect(() => {
    if (resolved) {
      setConfig(resolved);
      return;
    }
    let active = true;
    void prefetchAppConfig().then((value) => {
      if (active && value) setConfig(value);
    });
    return () => {
      active = false;
    };
  }, []);

  return config;
}
