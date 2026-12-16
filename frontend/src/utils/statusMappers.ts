import type { TFunction } from "i18next";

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
 * Map a raw Plex/Tautulli playback session state to plain-language localized copy.
 */
export function localizeSessionState(
  rawState: string | null | undefined,
  t: TFunction,
): string {
  const normalized = (rawState || "").trim().toLowerCase();
  switch (normalized) {
    case "playing":
      return t("status.sessionState.playing");
    case "paused":
      return t("status.sessionState.paused");
    case "buffering":
      return t("status.sessionState.buffering");
    case "stopped":
      return t("status.sessionState.stopped");
    default:
      return t("status.sessionState.unknown");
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
