import type { TFunction } from "i18next";

export const COMPOSITE_DEGRADED_GROUPS: Record<string, readonly string[]> = {
  downloads: ["qbittorrent", "radarr", "sonarr"],
  arr_health: ["radarr", "sonarr"],
};

/** Canonical brand capitalization for every upstream integration key. */
export const INTEGRATION_DISPLAY_NAMES: Record<string, string> = {
  plex: "Plex",
  tautulli: "Tautulli",
  radarr: "Radarr",
  sonarr: "Sonarr",
  pulsarr: "Pulsarr",
  qbittorrent: "qBittorrent",
  omnisub: "OmniSub",
  maintainerr: "Maintainerr",
};

/**
 * Resolve a raw integration key (e.g. `qbittorrent`, `omnisub`) to its canonical
 * brand display name without relying on CSS `capitalize`.
 */
export function formatIntegrationName(key: string): string {
  const normalized = key.trim().toLowerCase();
  if (INTEGRATION_DISPLAY_NAMES[normalized]) {
    return INTEGRATION_DISPLAY_NAMES[normalized];
  }
  const trimmed = key.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : key;
}

/**
 * Resolve a backend degraded source key (composite subsystem or integration key)
 * to a localized subsystem label or canonical integration brand name.
 * Unknown `snake_case` keys have underscores converted to spaces before capitalizing.
 */
export function formatDegradedSourceName(key: string, t: TFunction): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  const normalized = trimmed.toLowerCase();
  switch (normalized) {
    case "arr_health":
      return t("admin.degradedSources.arr_health");
    case "downloads":
      return t("admin.degradedSources.downloads");
    case "integrations":
      return t("admin.degradedSources.integrations");
  }
  if (INTEGRATION_DISPLAY_NAMES[normalized]) {
    return formatIntegrationName(normalized);
  }
  const humanized = trimmed.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  return humanized ? humanized.charAt(0).toUpperCase() + humanized.slice(1) : "";
}

/**
 * Returns true when `key` is a composite degraded group ("downloads" or "arr_health")
 * and every configured member of that group is currently in maintenance mode.
 * Unconfigured services do not count as active members.
 */
export function isCompositeDegradedKeyInMaintenance(
  key: string,
  services?: Record<string, { configured: boolean; maintenance?: boolean }>,
): boolean {
  if (!services) return false;
  const group = COMPOSITE_DEGRADED_GROUPS[key];
  if (!group) return false;
  const configuredMembers = group
    .map((svc) => services[svc])
    .filter(
      (info): info is { configured: boolean; maintenance?: boolean } =>
        Boolean(info?.configured),
    );
  return (
    configuredMembers.length > 0 &&
    configuredMembers.every((info) => Boolean(info.maintenance))
  );
}
