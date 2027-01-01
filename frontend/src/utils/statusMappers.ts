import type { TFunction } from "i18next";

import type { ArrHealthSummary, ArrServiceState, ServerLoad, TelemetryState } from "../api";
import {
  ADMIN_SERVICE_LABELS,
  COMPOSITE_DEGRADED_GROUPS,
  INTEGRATION_DISPLAY_NAMES,
  excludeMaintenanceFromDegraded,
  formatDegradedSourceName,
  formatIntegrationName,
  formatServiceNames,
  isCompositeDegradedKeyInMaintenance,
} from "./maintenanceDegraded";

export {
  ADMIN_SERVICE_LABELS,
  COMPOSITE_DEGRADED_GROUPS,
  INTEGRATION_DISPLAY_NAMES,
  excludeMaintenanceFromDegraded,
  formatDegradedSourceName,
  formatIntegrationName,
  formatServiceNames,
  isCompositeDegradedKeyInMaintenance,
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
    case "moving":
      return t("status.stateMoving");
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
