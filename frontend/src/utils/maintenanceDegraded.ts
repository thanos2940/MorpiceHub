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

export const ADMIN_SERVICE_LABELS: Record<string, string> = {
  ...INTEGRATION_DISPLAY_NAMES,
  plex_discover: "Plex Discover",
  downloads: "Downloads",
  availability: "Library",
};

/**
 * Format a degraded map or maintenance service array into a comma-separated
 * label list: technical integration names for admins, plain localized labels
 * for standard members (deduplicated).
 */
export function formatServiceNames(
  services: Record<string, string> | readonly string[] | null | undefined,
  isAdmin: boolean,
  t: TFunction,
): string {
  if (!services) return "";
  const keys = Array.isArray(services) ? services : Object.keys(services);
  if (keys.length === 0) return "";

  if (isAdmin) {
    const labels = keys
      .map((k) => {
        const normalized = k.trim().toLowerCase();
        return ADMIN_SERVICE_LABELS[normalized] ?? formatIntegrationName(k);
      })
      .filter(Boolean);
    return Array.from(new Set(labels)).join(", ");
  }

  const userLabels: Record<string, string> = {
    qbittorrent: t("requests.degradedServices.downloads"),
    downloads: t("requests.degradedServices.downloads"),
    radarr: t("requests.degradedServices.movies"),
    sonarr: t("requests.degradedServices.shows"),
    pulsarr: t("requests.degradedServices.requests"),
    plex: t("requests.degradedServices.library"),
    availability: t("requests.degradedServices.library"),
    plex_discover: t("requests.degradedServices.search"),
    maintainerr: t("requests.degradedServices.cleanup"),
    tautulli: t("requests.degradedServices.playback"),
    omnisub: t("requests.degradedServices.subtitles"),
  };

  const labels = keys.map(
    (k) => userLabels[k.trim().toLowerCase()] ?? t("requests.degradedServices.fallback"),
  );
  return Array.from(new Set(labels)).join(", ");
}
