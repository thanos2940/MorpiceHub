import type { TFunction } from "i18next";

import type { DownloadItem } from "../api";
import { localizeDownloadState } from "./statusMappers";

/**
 * Clean a raw torrent release name into a proper media title.
 * Examples:
 *   "Dune.Part.Two.2024.1080p.WEBRip.x264-GROUP" -> "Dune Part Two (2024)"
 *   "Severance.S02E01.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX" -> "Severance - S02E01"
 */
export function cleanReleaseName(rawName: string): string {
  if (!rawName) return "Unknown";

  const name = rawName.trim();

  // 1. Check TV show pattern: Title.S01E02...
  const tvMatch = name.match(/^(.*?)[. _-]+[Ss](\d{1,2})[Ee](\d{1,2})(?:[. _-]+.*)?$/i);
  if (tvMatch) {
    const show = tvMatch[1].replace(/[._]/g, " ").trim();
    const s = parseInt(tvMatch[2], 10);
    const e = parseInt(tvMatch[3], 10);
    const sStr = s < 10 ? `0${s}` : `${s}`;
    const eStr = e < 10 ? `0${e}` : `${e}`;
    return `${show} - S${sStr}E${eStr}`;
  }

  // 2. Check Movie pattern: Title.2024.1080p...
  const movieMatch = name.match(/^(.*?)[. _-]+((?:19|20)\d{2})(?:[. _-]+.*)?$/i);
  if (movieMatch) {
    let movie = movieMatch[1].replace(/[._]/g, " ").trim();
    const year = movieMatch[2];
    if (movie.endsWith(year)) {
      movie = movie.slice(0, -year.length).trim();
    }
    return movie ? `${movie} (${year})` : `Movie (${year})`;
  }

  // 3. Fallback: Strip release scene tags
  let cleaned = name.replace(
    /[. _-]+(?:1080p|720p|2160p|480p|4k|uhd|web-?dl|webrip|bluray|bdrip|brrip|hdtv|x264|x265|hevc|avc|h\.?264|h\.?265|ddp5\.?1|aac|ac3|dts|atmos|truehd|remux|repack|proper|internal|extended|unrated|directors\.cut).*/i,
    "",
  );
  cleaned = cleaned.replace(/-[A-Za-z0-9_]+$/, "");
  cleaned = cleaned.replace(/[._]/g, " ").trim();
  return cleaned || name;
}

/**
 * Returns the cleanest display name for a download item.
 */
export function getCleanMediaTitle(download: DownloadItem): string {
  if (download.clean_title) return download.clean_title;
  if (download.title) return cleanReleaseName(download.title);
  return cleanReleaseName(download.name);
}

const GREEK_SUBTITLE_CODES = new Set(["el", "ell", "gre"]);

/**
 * Inspect `language_code` and `language` separately so a missing `language`
 * field never introduces leading whitespace that breaks exact ISO-639 checks.
 */
export function isGreekSubtitleTrack(sub: {
  language?: string | null;
  language_code?: string | null;
}): boolean {
  const code = (sub.language_code ?? "").trim().toLowerCase();
  if (code && GREEK_SUBTITLE_CODES.has(code)) return true;
  const lang = stripDiacritics((sub.language ?? "").trim()).toLowerCase();
  return lang.includes("greek") || lang.includes("ελλην");
}

/**
 * Strip combining diacritical marks (e.g. Greek tonos) via Unicode NFD
 * decomposition so accented and unaccented text match identically.
 */
export function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

const OPTION_BLOCK_HEADERS = new Set([
  "option",
  "options",
  "choice",
  "choices",
  "action",
  "actions",
  "επιλογες",
  "επιλογη",
]);

function isOptionBlockHeader(header: string): boolean {
  return OPTION_BLOCK_HEADERS.has(stripDiacritics(header).trim().toLowerCase());
}

function isOptionBlockHeaderPrefix(fragment: string): boolean {
  const normalized = stripDiacritics(fragment).trim().toLowerCase();
  if (!normalized) return true;
  for (const header of OPTION_BLOCK_HEADERS) {
    if (header.startsWith(normalized)) return true;
  }
  return false;
}

/**
 * Parses options out of assistant responses formatted as:
 * [Options: Item 1 | Item 2 | Item 3]
 *
 * Splits strictly on `|` so options containing commas stay intact.
 */
export function parseOptions(content: string): {
  cleanContent: string;
  options: string[];
} {
  if (!content) return { cleanContent: "", options: [] };

  const options: string[] = [];

  // Strip completed [Options: ...] / [Επιλογές: ...] / [Επιλογες: ...] blocks
  let cleanContent = content.replace(/\[([^:\]]+):\s*([^\]]+)\]/g, (full, header: string, rawList: string) => {
    if (!isOptionBlockHeader(header)) return full;
    const items = rawList
      .split("|")
      .map((s) => s.trim().replace(/^\*+|\*+$/g, "").trim())
      .filter(Boolean);
    options.push(...items);
    return "";
  });

  // Also strip any partial trailing [Options: ... that is still streaming
  cleanContent = cleanContent.replace(/\[([^:\]]+):[^\]]*$/, (full, header: string) =>
    isOptionBlockHeader(header) ? "" : full,
  );

  // Strip trailing incomplete option prefixes before the colon arrives (e.g. "[", "[Opt", "[Options", "[Επιλ")
  cleanContent = cleanContent.replace(/\[([^:\]]*)$/, (full, fragment: string) =>
    isOptionBlockHeaderPrefix(fragment) ? "" : full,
  );

  // Models sometimes wrap the block ("[[Options: ...]]" or "**[Options: ...]**"),
  // which leaves stray brackets or bold markers behind once the inner match is
  // stripped. Clear that debris rather than rendering it.
  if (options.length > 0) {
    cleanContent = cleanContent.replace(/\*{0,2}\[\s*\]\*{0,2}/g, "");
  }

  return {
    cleanContent: cleanContent.trim(),
    options,
  };
}

/**
 * Turn a remaining-seconds count into something a non-technical reader can
 * act on. Deliberately vague at the extremes: "3h 47m" reads as precision the
 * estimate does not actually have.
 */
export function humanTimeLeft(seconds: number | null, lang: "el" | "en"): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;

  const minutes = Math.round(seconds / 60);
  if (minutes < 2) return lang === "el" ? "σχεδόν έτοιμο" : "almost done";
  if (minutes < 60) {
    return lang === "el" ? `${minutes} λεπτά` : `${minutes} min`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    if (lang === "el") return hours === 1 ? "περίπου 1 ώρα" : `περίπου ${hours} ώρες`;
    return hours === 1 ? "about 1 hour" : `about ${hours} hours`;
  }

  return lang === "el" ? "πάνω από μια μέρα" : "over a day";
}

/**
 * The requests API hands back an already-formatted countdown ("15m", "1h 10m",
 * "45s", "unknown") or a raw .NET TimeSpan ("00:15:32", "1.02:30:00",
 * "00:15:32.5000000") rather than seconds. Parse it back so it can be phrased
 * the same plain way as everywhere else instead of leaking raw ETAs.
 */
export function humanEtaLabel(raw: string | null, lang: "el" | "en"): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;

  if (trimmed.includes(":")) {
    const tsMatch = /^(?:(\d+)\.)?(\d+):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(trimmed);
    if (!tsMatch) return null;
    const days = tsMatch[1] ? Number(tsMatch[1]) : 0;
    const hours = Number(tsMatch[2]);
    const minutes = Number(tsMatch[3]);
    const secs = Number(tsMatch[4]);
    if (minutes > 59 || secs > 59) return null;
    const totalSeconds = days * 86400 + hours * 3600 + minutes * 60 + secs;
    return totalSeconds > 0 ? humanTimeLeft(totalSeconds, lang) : null;
  }

  let seconds = 0;
  const pattern = /(\d+)\s*([dhms])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(trimmed)) !== null) {
    const value = Number(match[1]);
    const unit = match[2];
    seconds +=
      unit === "d" ? value * 86400 : unit === "h" ? value * 3600 : unit === "m" ? value * 60 : value;
  }

  return seconds > 0 ? humanTimeLeft(seconds, lang) : null;
}

/**
 * Return true when a transfer speed value represents zero, missing, or invalid
 * throughput (for example `"0 B/s"`, `"0.0 KB/s"`, `0`, or `null`).
 */
export function isIdleDownloadSpeed(speed: string | number | null | undefined): boolean {
  if (speed == null) return true;
  if (typeof speed === "number") return !Number.isFinite(speed) || speed <= 0;
  const trimmed = speed.trim();
  if (!trimmed) return true;
  const match = trimmed.match(/^([+-]?\d+(?:\.\d+)?)/);
  if (match) {
    return Number(match[1]) <= 0;
  }
  return false;
}

/**
 * Return the trimmed speed string only when it represents a positive transfer
 * rate; otherwise return `null` so UI labels omit `"0 B/s"`.
 */
export function getActiveDownloadSpeed(speed: string | null | undefined): string | null {
  if (typeof speed !== "string" || isIdleDownloadSpeed(speed)) {
    return null;
  }
  return speed.trim();
}

/**
 * Return true for non-stuck downloads that have not started moving yet
 * (0% progress and an idle transfer speed).
 */
export function isIdleDownloadState(params: {
  progress?: number | null;
  speed?: string | number | null;
  stuck?: boolean | null;
}): boolean {
  if (params.stuck) return false;
  const progress = Number(params.progress ?? 0);
  const isZeroProgress = !Number.isFinite(progress) || progress <= 0;
  return isZeroProgress && isIdleDownloadSpeed(params.speed);
}

export type DownloadPresentationPhase = "stuck" | "importing" | "idle" | "active";

export interface DownloadPresentationInput {
  progress?: number | null;
  speed?: string | number | null;
  state?: string | null;
  stuck?: boolean | null;
}

export interface DownloadPresentationOptions {
  /**
   * Operator mode: keep explicit localized state labels (`Queued`, `Paused`)
   * for idle items instead of replacing them with `Waiting to start`, while
   * still replacing misleading `downloading`, empty, or unknown states.
   */
  preserveExplicitIdleState?: boolean;
  /** Override badge label for stuck items (defaults to `chat.widgets.stuckLabel`). */
  stuckBadgeLabel?: string;
  /** Override badge label for active items (defaults to localized download state). */
  activeBadgeLabel?: string;
  /** Override subline fallback for importing items (defaults to `requests.importingToLibrary`). */
  importingSublineFallback?: string;
  /** Minimum visible progress width for active transfers (defaults to `0`). */
  minActiveProgress?: number;
  /** Clamp progress to 100 while importing (defaults to `false`). */
  importingFullProgress?: boolean;
}

export interface DownloadPresentation {
  phase: DownloadPresentationPhase;
  isStuck: boolean;
  isImporting: boolean;
  isIdle: boolean;
  isActive: boolean;
  badgeClass: "tag-amber" | "tag-blue" | "tag-gray" | "tag-orange";
  badgeLabel: string;
  sublineFallback: string;
  stateLabel: string;
  pct: number;
  progress: number;
  hasActiveGlow: boolean;
}

const IMPORTING_DOWNLOAD_STATES = new Set(["importing", "importpending"]);
const EXPLICIT_IDLE_DOWNLOAD_STATES = new Set(["queued", "delay", "paused"]);

/**
 * Resolve a normalized download item into a consistent presentation contract
 * shared across Chat widgets, Chat StatusCard, Requests, and Admin Downloads.
 *
 * Priority order: `stuck` -> `importing` -> `idle` -> `active`.
 */
export function resolveDownloadPresentation(
  item: DownloadPresentationInput,
  t: TFunction,
  options?: DownloadPresentationOptions,
): DownloadPresentation {
  const normalizedState = String(item.state || "").trim().toLowerCase();
  const stateLabel = localizeDownloadState(item.state, t);
  const rawPct = Number(item.progress ?? 0);
  const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;

  const isStuck = Boolean(item.stuck);
  const isImporting = !isStuck && IMPORTING_DOWNLOAD_STATES.has(normalizedState);
  const isIdle =
    !isStuck &&
    !isImporting &&
    isIdleDownloadState({
      progress: item.progress,
      speed: item.speed,
      stuck: item.stuck,
    });
  const isActive = !isStuck && !isImporting && !isIdle;

  const phase: DownloadPresentationPhase = isStuck
    ? "stuck"
    : isImporting
      ? "importing"
      : isIdle
        ? "idle"
        : "active";

  const badgeClass: DownloadPresentation["badgeClass"] = isStuck
    ? "tag-amber"
    : isImporting
      ? "tag-blue"
      : isIdle
        ? "tag-gray"
        : "tag-orange";

  const preserveExplicitIdle = Boolean(
    options?.preserveExplicitIdleState && EXPLICIT_IDLE_DOWNLOAD_STATES.has(normalizedState),
  );

  const badgeLabel = isStuck
    ? (options?.stuckBadgeLabel ?? t("chat.widgets.stuckLabel"))
    : isImporting
      ? stateLabel
      : isIdle
        ? preserveExplicitIdle
          ? stateLabel
          : t("requests.waitingToStart")
        : (options?.activeBadgeLabel ?? stateLabel);

  const sublineFallback = isImporting
    ? (options?.importingSublineFallback ?? t("requests.importingToLibrary"))
    : isIdle
      ? preserveExplicitIdle
        ? stateLabel
        : t("requests.waitingForDownload")
      : stateLabel;

  const minActiveProgress = options?.minActiveProgress ?? 0;
  const progress =
    isImporting && options?.importingFullProgress
      ? 100
      : isIdle
        ? 0
        : isActive && minActiveProgress > 0
          ? Math.max(minActiveProgress, pct)
          : pct;

  return {
    phase,
    isStuck,
    isImporting,
    isIdle,
    isActive,
    badgeClass,
    badgeLabel,
    sublineFallback,
    stateLabel,
    pct,
    progress,
    hasActiveGlow: isActive,
  };
}

