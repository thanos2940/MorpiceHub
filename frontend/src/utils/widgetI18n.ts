import type { PlaybackReasonCode } from "../api";

import type { TFunction } from "i18next";

/** Helpers build some keys at runtime, so they call `t` through a loose signature. */
type LooseTranslate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Localize raw Tautulli/Plex playback state enums (`playing`, `paused`, `buffering`, `stopped`).
 */
export function localizePlaybackState(
  rawState: string | null | undefined,
  tFn: TFunction,
): string | null {
  const t = tFn as unknown as LooseTranslate;
  const normalized = (rawState || "").trim().toLowerCase();
  if (!normalized) return null;
  switch (normalized) {
    case "playing":
      return t("chat.widgets.playbackState.playing");
    case "paused":
      return t("chat.widgets.playbackState.paused");
    case "buffering":
      return t("chat.widgets.playbackState.buffering");
    case "stopped":
      return t("chat.widgets.playbackState.stopped");
    default:
      return rawState ?? null;
  }
}

/**
 * Localize a structured playback diagnosis reason code from `derive_playback_diagnosis`.
 */
export function localizePlaybackReason(
  reason: PlaybackReasonCode,
  tFn: TFunction,
): string | null {
  const t = tFn as unknown as LooseTranslate;
  switch (reason.code) {
    case "buffering":
      return t("chat.widgets.playbackReasons.buffering");
    case "slow_transcode":
      return t("chat.widgets.playbackReasons.slow_transcode", {
        speed: reason.speed ?? "?",
      });
    case "subtitles_burned":
      return t("chat.widgets.playbackReasons.subtitles_burned");
    case "video_downscaled":
      return t("chat.widgets.playbackReasons.video_downscaled", {
        source: reason.source ?? "",
        target: reason.target ?? "",
      });
    case "video_codec_unsupported":
      return t("chat.widgets.playbackReasons.video_codec_unsupported", {
        source: reason.source ?? "",
        target: reason.target ?? "",
      });
    case "video_transcoding":
      return t("chat.widgets.playbackReasons.video_transcoding");
    case "video_remuxed":
      return t("chat.widgets.playbackReasons.video_remuxed");
    case "audio_transcoding": {
      const hasCodec = Boolean(reason.codec);
      const hasChannels = typeof reason.channels === "number" && reason.channels > 2;
      if (hasCodec && hasChannels) {
        return t("chat.widgets.playbackReasons.audio_transcoding_codec_channels", {
          codec: reason.codec,
          channels: reason.channels,
        });
      }
      if (hasCodec) {
        return t("chat.widgets.playbackReasons.audio_transcoding_codec", {
          codec: reason.codec,
        });
      }
      if (hasChannels) {
        return t("chat.widgets.playbackReasons.audio_transcoding_channels", {
          channels: reason.channels,
        });
      }
      return t("chat.widgets.playbackReasons.audio_transcoding");
    }
    default:
      return null;
  }
}

/**
 * Resolve the list of localized playback reason lines for a widget/session,
 * preferring structured `reason_codes` and falling back to legacy `reasons`.
 */
export function resolvePlaybackReasons(
  reasonCodes: PlaybackReasonCode[] | null | undefined,
  legacyReasons: string[] | null | undefined,
  tFn: TFunction,
): string[] {
  if (reasonCodes && reasonCodes.length > 0) {
    const localized = reasonCodes
      .map((rc) => localizePlaybackReason(rc, tFn))
      .filter((line): line is string => Boolean(line));
    if (localized.length > 0) return localized;
  }
  return legacyReasons ?? [];
}

/**
 * Format an ISO timestamp in Greek local time (`Europe/Athens`) for the active UI language.
 * Falls back to returning the raw string if it is already pre-formatted (e.g. "14:00").
 */
export function formatAthensTime(raw: string, lang: "el" | "en"): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;

  const locale = lang === "el" ? "el-GR" : "en-US";
  const tz = "Europe/Athens";
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);

  const isToday = dayKey(parsed) === dayKey(new Date());
  if (isToday) {
    return new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(parsed);
  }
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(parsed);
}

/**
 * Localize a `subtitles_status` widget summary note from its structured code + params,
 * falling back to legacy `summary_note` for persisted conversations.
 */
export function localizeSubtitleSummaryNote(
  code: string | null | undefined,
  params: Record<string, string | number | null | undefined> | null | undefined,
  fallbackNote: string | null | undefined,
  tFn: TFunction,
  lang: "el" | "en",
): string | null {
  const t = tFn as unknown as LooseTranslate;
  switch (code) {
    case "unavailable_image_subtitles_only":
      return t("chat.widgets.subtitleNotes.unavailable_image_subtitles_only");
    case "unavailable_no_subtitles":
      return t("chat.widgets.subtitleNotes.unavailable_no_subtitles");
    case "unavailable_no_source_language":
      return t("chat.widgets.subtitleNotes.unavailable_no_source_language");
    case "unavailable_media_unreachable":
      return t("chat.widgets.subtitleNotes.unavailable_media_unreachable");
    case "unavailable_ffmpeg_unavailable":
      return t("chat.widgets.subtitleNotes.unavailable_ffmpeg_unavailable");
    case "unavailable_probe_failed":
      return t("chat.widgets.subtitleNotes.unavailable_probe_failed");
    case "unavailable_generic":
      return t("chat.widgets.subtitleNotes.unavailable_generic");
    case "throughput_quota":
      return t("chat.widgets.subtitleNotes.throughput_quota");
    case "throughput_quota_until": {
      const pausedUntil = params?.paused_until;
      if (pausedUntil) {
        return t("chat.widgets.subtitleNotes.throughput_quota_until", {
          until: formatAthensTime(String(pausedUntil), lang),
        });
      }
      return t("chat.widgets.subtitleNotes.throughput_quota");
    }
    case "throughput_paused":
      return t("chat.widgets.subtitleNotes.throughput_paused");
    case "throughput_stopped":
      return t("chat.widgets.subtitleNotes.throughput_stopped");
    default:
      return fallbackNote || null;
  }
}

/**
 * Localize a `whats_new` partial-load warning from structured `partial_sources` enums,
 * falling back to legacy `partial` prose for persisted conversations.
 */
export function localizeWhatsNewPartial(
  partialSources: string[] | null | undefined,
  fallbackPartial: string | null | undefined,
  tFn: TFunction,
): string | null {
  const t = tFn as unknown as LooseTranslate;
  if (partialSources && partialSources.length > 0) {
    const labels = partialSources.map((src) => {
      switch (src) {
        case "plex":
          return t("chat.widgets.whatsNewSources.plex");
        case "radarr_calendar":
          return t("chat.widgets.whatsNewSources.radarr_calendar");
        case "sonarr_calendar":
          return t("chat.widgets.whatsNewSources.sonarr_calendar");
        default:
          return src;
      }
    });
    return t("chat.widgets.whatsNewPartial", { sources: labels.join(", ") });
  }
  return fallbackPartial || null;
}

/**
 * Localize escalation status enum (`open`, `acknowledged`, `resolved`).
 */
export function localizeEscalationStatus(
  rawStatus: string | null | undefined,
  tFn: TFunction,
): string {
  const t = tFn as unknown as LooseTranslate;
  const normalized = (rawStatus || "").trim().toLowerCase();
  switch (normalized) {
    case "open":
      return t("chat.widgets.escalationStatus.open");
    case "acknowledged":
      return t("chat.widgets.escalationStatus.acknowledged");
    case "resolved":
      return t("chat.widgets.escalationStatus.resolved");
    default:
      return rawStatus || "";
  }
}
