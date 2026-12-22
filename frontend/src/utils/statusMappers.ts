import type { TFunction } from "i18next";

import type { ArrHealthSummary, ArrServiceState, ServerLoad, TelemetryState } from "../api";
import {
  COMPOSITE_DEGRADED_GROUPS,
  isCompositeDegradedKeyInMaintenance,
} from "./maintenanceDegraded";

export { COMPOSITE_DEGRADED_GROUPS, isCompositeDegradedKeyInMaintenance };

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
 * Filter out services in maintenance mode and composite degraded keys whose
 * configured constituent services are all in maintenance mode.
 */
export function filterDegradedForMaintenance(
  degraded?: Record<string, string>,
  services?: Record<string, { configured: boolean; maintenance?: boolean }>,
): Record<string, string> {
  if (!degraded) return {};
  return Object.fromEntries(
    Object.entries(degraded).filter(
      ([key]) =>
        !services?.[key]?.maintenance &&
        !isCompositeDegradedKeyInMaintenance(key, services),
    ),
  );
}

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

const ADMIN_SERVICE_LABELS: Record<string, string> = {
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

/**
 * Backwards-compatible wrapper for formatting a `degraded` record map.
 */
export function formatDegradedServices(
  map: Record<string, string>,
  isAdmin: boolean,
  t: TFunction,
): string {
  return formatServiceNames(map, isAdmin, t);
}

export type ResolvedTelemetryState = TelemetryState | "unreachable";

/**
 * Resolve the hero telemetry state from `/status` payload + hub reachability,
 * preserving backward compatibility with payloads that omit `telemetry_state`.
 */
export function resolveTelemetryState(
  load: Pick<ServerLoad, "available" | "is_online" | "load" | "maintenance" | "telemetry_state"> | null | undefined,
  hubUnreachable: boolean,
): ResolvedTelemetryState {
  if (hubUnreachable) return "unreachable";
  const explicit = load?.telemetry_state;
  if (
    explicit === "online" ||
    explicit === "degraded" ||
    explicit === "maintenance" ||
    explicit === "offline" ||
    explicit === "unconfigured" ||
    explicit === "error"
  ) {
    return explicit;
  }
  if (load?.maintenance) {
    return "maintenance";
  }
  if (!load || load.available === false || load.is_online === false) {
    return "offline";
  }
  return load.load === "heavy" ? "degraded" : "online";
}

/**
 * Resolve the explicit health state of Radarr or Sonarr, never returning
 * `"healthy"` unless the service is explicitly configured and succeeded.
 */
export function resolveArrServiceState(
  arrHealth: ArrHealthSummary | null | undefined,
  service: "radarr" | "sonarr",
  integrations?: Record<string, { configured: boolean; reachable: boolean; maintenance?: boolean }>,
): ArrServiceState {
  const explicit = arrHealth?.status?.[service];
  if (
    explicit === "healthy" ||
    explicit === "warnings" ||
    explicit === "maintenance" ||
    explicit === "unconfigured" ||
    explicit === "error"
  ) {
    return explicit;
  }
  if (arrHealth?.degraded?.[service]) {
    return "error";
  }
  const probe = integrations?.[service];
  if (probe && !probe.configured) {
    return "unconfigured";
  }
  if (probe?.maintenance) {
    return "maintenance";
  }
  const warnings = arrHealth?.[service] ?? [];
  if (warnings.length > 0) {
    return "warnings";
  }
  if (probe?.configured) {
    return probe.reachable ? "healthy" : "error";
  }
  return "unconfigured";
}

/**
 * Map a raw Radarr/Sonarr/qBittorrent download state to plain-language localized copy.
 * Unknown or empty states fall back cleanly instead of leaking raw backend enums.
 */
export function localizeDownloadState(
  rawState: string | null | undefined,
  t: TFunction,
): string {
  const normalized = (rawState || "").trim().toLowerCase();
  switch (normalized) {
    case "downloading":
      return t("status.stateDownloading");
    case "importing":
    case "importpending":
      return t("status.stateImporting");
    case "stalled":
      return t("status.stateStalled");
    case "paused":
      return t("status.statePaused");
    case "queued":
    case "delay":
      return t("status.stateQueued");
    case "checking":
      return t("status.stateChecking");
    case "seeding":
      return t("status.stateSeeding");
    case "completed":
      return t("status.stateCompleted");
    case "error":
    case "warning":
      return t("status.stateError");
    default:
      return t("status.stateUnknown");
  }
}

/**
 * Resolve a localized display label for an audio or subtitle track, falling back
 * to the localized track category name when language and title are missing.
 */
export function localizeTrackLabel(
  track: { language?: string | null; title?: string | null },
  kind: "audio" | "subtitle",
  t: TFunction,
): string {
  const label = track.language?.trim() || track.title?.trim();
  if (label) return label;
  return kind === "audio" ? t("chat.widgets.audioTracks") : t("chat.widgets.subtitleTracks");
}

/**
 * Resolve a localized display title for an attached Plex stream.
 */
export function localizeStreamTitle(
  title: string | null | undefined,
  t: TFunction,
): string {
  const clean = title?.trim();
  return clean || t("chat.attachedStream.defaultTitle");
}

/**
 * Format remaining days for leaving-soon titles using existing localized keys.
 */
export function formatDaysLeft(daysLeft: number, t: TFunction): string {
  if (daysLeft <= 0) return t("requests.daysLeftToday");
  if (daysLeft === 1) return t("requests.daysLeftOne");
  return t("requests.daysLeft", { days: daysLeft });
}
