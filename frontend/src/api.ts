/** Typed client for the hub API. */
import type { TFunction } from "i18next";

import {
  clearOfflineStore,
  isOfflineEligiblePath,
  readOfflineApiSnapshot,
  readOfflineConversation,
  readOfflineConversations,
  removeOfflineConversation,
  saveOfflineApiResponse,
  saveOfflineConversation,
  saveOfflineConversations,
  touchOfflineApiResponse,
} from "./utils/offlineStore";

export interface User {
  id: number;
  username: string;
  email: string | null;
  avatar_url: string | null;
  role: "user" | "admin";
  locale: string;
  can_request: boolean;
}

export interface PlaybackReasonCode {
  code: string;
  source?: string;
  target?: string;
  codec?: string;
  channels?: number;
  speed?: string | number;
}

export interface Diagnosis {
  decision: string;
  is_transcoding: boolean;
  hardware_accelerated: boolean;
  throttled: boolean;
  transcode_speed: number | null;
  severity: "ok" | "degraded" | "problem";
  reasons: string[];
  reason_codes?: PlaybackReasonCode[];
}

export interface PlaybackSession {
  session_key: string;
  state: string;
  progress_percent: number;
  player: string;
  product: string;
  platform: string;
  location: string;
  bandwidth_kbps: number;
  stream_bitrate_kbps?: number;
  quality_profile: string | null;
  source_resolution: string | null;
  stream_resolution: string | null;
  title?: string;
  media_type?: string;
  user?: string;
  user_id?: string;
  diagnosis: Diagnosis;
}

export interface DiskMetric {
  path: string;
  total_gb: number;
  used_gb: number;
  free_gb: number;
  warn_gb: number;
  recover_gb: number;
  low: boolean;
}

export interface ArrHealthItem {
  type?: string | null;
  message?: string | null;
  source?: string | null;
  wiki_url?: string | null;
}

export type ArrServiceState = "healthy" | "warnings" | "maintenance" | "unconfigured" | "error";

export interface ArrHealthSummary {
  radarr: ArrHealthItem[];
  sonarr: ArrHealthItem[];
  degraded?: Record<string, string>;
  status?: {
    radarr?: ArrServiceState;
    sonarr?: ArrServiceState;
  };
}

export interface CircuitBreakerStatus {
  state: "closed" | "open" | "half_open";
  failures: number;
  threshold: number;
  retry_after_seconds: number;
}

export type TelemetryState = "online" | "degraded" | "maintenance" | "offline" | "unconfigured" | "error";

export interface ServiceHealthMeta {
  degraded?: Record<string, string>;
  maintenance?: string[];
  retry_after?: number | null;
}

export interface IntegrationDiagnostic {
  configured: boolean;
  reachable: boolean;
  maintenance?: boolean;
  latency_ms?: number | null;
  status_code?: number | null;
  error?: string | null;
  error_code?: string | null;
  checked_at?: string | null;
  circuit_breaker?: CircuitBreakerStatus;
}

export interface ServerLoad {
  available: boolean;
  is_online?: boolean;
  maintenance?: boolean;
  telemetry_state?: TelemetryState;
  app_name?: string;
  reason?: string;
  retry_after?: number;
  stream_count: number;
  transcode_count: number;
  direct_play_count: number;
  buffering_count: number;
  paused_count: number;
  total_bandwidth_mbps: number;
  load: "light" | "moderate" | "heavy";
  sessions?: PlaybackSession[];
  arr_health?: ArrHealthSummary;
  disks?: DiskMetric[];
}

export interface DownloadItem {
  hash: string;
  name: string;
  title?: string;
  clean_title?: string;
  progress: number;
  download_speed: number;
  download_speed_human: string;
  upload_speed: number;
  upload_speed_human: string;
  eta: number | null;
  eta_human: string;
  state: string;
  raw_state: string;
  size: number;
  size_human: string;
  downloaded: number;
  downloaded_human: string;
  seeds: number;
  peers: number;
  media_type?: string;
  /** True when this download is not progressing and will not fix itself. */
  stuck?: boolean;
  /** Stable code from the backend; the UI localizes copy from it. */
  stuck_reason?: StuckReason | null;
  /** Plain-English fallback, used when a reason code has no localized copy. */
  stuck_message?: string | null;
  stuck_for_seconds?: number | null;
  /** The user cannot resolve this themselves — the owner has to. */
  needs_owner?: boolean;
  /** Raw upstream message. Only ever populated for admins. */
  stuck_detail?: string | null;
  /** Queue metadata populated on `/api/admin/downloads`. */
  queue_id?: number | null;
  queue_ids?: number[];
  item_id?: number | null;
  episode_ids?: number[];
}

/** Why a download stopped. Mirrors `app.integrations.download_health`. */
export type StuckReason =
  | "no_space"
  | "import_failed"
  | "import_stuck"
  | "permissions"
  | "no_seeds"
  | "stalled"
  | "no_metadata"
  | "download_error"
  | "client_offline"
  | "paused"
  | "unknown";

export interface DownloadTelemetry {
  available: boolean;
  maintenance?: boolean;
  reason?: string;
  active_count: number;
  total_download_speed: number;
  total_download_speed_human?: string;
  total_upload_speed: number;
  total_upload_speed_human?: string;
  connection_status?: string;
  stuck_count?: number;
  needs_owner_count?: number;
  downloads: DownloadItem[];
  degraded?: Record<string, string>;
}

export interface AppConfig {
  app_name: string;
  owner_name: string;
  default_locale: string;
}

export interface MediaCandidate {
  title: string;
  year: number | null;
  media_type: string;
  rating_key: string;
  summary: string;
  thumb: string | null;
}

export type DerivedRequestStateCode =
  | "stuck"
  | "failed"
  | "held"
  | "downloading"
  | "searching"
  | "missing_subtitles"
  | "available"
  | "cancelled";

export interface DerivedRequestState {
  code: DerivedRequestStateCode | string;
  params: Record<string, unknown>;
}

export interface PulseRev {
  requests: string;
  subtitles: string;
  attention: string;
}

export interface PulseBadges {
  subtitles_unseen: number;
  attention: number;
}

export interface PulseLiveTick {
  request_id: string;
  title: string;
  state: DerivedRequestStateCode | string;
  pct: number;
  eta_s: number | null;
  has_live_speed: boolean;
}

export interface PulseResponse {
  rev: PulseRev;
  badges: PulseBadges;
  live: PulseLiveTick[];
  as_of: {
    torrents: number | null;
    radarr_queue: number | null;
    sonarr_queue: number | null;
  };
  next_ms: number;
}

export interface UserRequestItem {
  id: string;
  audit_id?: number | null;
  rating_key?: string | null;
  title: string;
  year: number | null;
  media_type: string;
  season?: number | null;
  episode?: number | null;
  thumb: string | null;
  poster?: string | null;
  tmdb_id?: number | null;
  tvdb_id?: number | null;
  has_file?: boolean | null;
  status: "downloading" | "importing" | "queued" | "completed" | "cancelled" | "stuck";
  progress: number;
  download_speed: string | null;
  has_live_speed?: boolean;
  eta: string | null;
  monitored?: boolean | null;
  created_at: string | null;
  plex_url?: string | null;
  stuck_reason?: StuckReason | null;
  stuck_message?: string | null;
  stuck_for_seconds?: number | null;
  stuck_detail?: string | null;
  needs_owner?: boolean;
  in_library?: boolean;
  held_reason?: "quota_exceeded" | "watchlist_cap" | "pending_approval" | null;
  derived_state?: DerivedRequestState | null;
}

export interface QuotaMeter {
  quota_type?: string | null;
  limit: number | null;
  used: number;
  exceeded: boolean;
  reset_date?: string | null;
  watchlist_cap?: number | null;
  watchlist_usage?: number | null;
  watchlist_cap_exceeded: boolean;
  pending_held: number;
}

export interface UserQuotaSummary {
  movie: QuotaMeter | null;
  show: QuotaMeter | null;
  any_exceeded: boolean;
  movie_exceeded?: boolean;
  show_exceeded?: boolean;
  pending_items?: {
    title: string;
    media_type: string;
    year?: number | null;
    rating_key?: string | null;
    status: string;
    thumb?: string | null;
  }[];
  watchlist_items?: {
    title: string;
    media_type: string;
    year?: number | null;
    rating_key?: string | null;
    status: string;
    thumb?: string | null;
  }[];
}

export interface LeavingSoonItem {
  collection_id: number;
  collection_title: string;
  media_server_id: string;
  tmdb_id?: number | null;
  title: string;
  year: number | null;
  media_type: "movie" | "show" | string;
  days_left: number;
  delete_at: string | null;
  poster: string | null;
  plex_url: string | null;
}

export interface PlaybackCheckupIssue {
  kind: "quality_downscale" | "subtitle_burn" | "web_player" | "tv_audio_transcode";
  count: number;
  device: string;
  from_res?: string;
  to_res?: string;
  codec?: string;
  guide_id: string;
}

export interface UserEscalation {
  id: number;
  summary: string;
  status: string;
  admin_reply: string | null;
  replied_at: string | null;
  created_at: string;
}

export interface RequestSearchCandidate {
  rating_key: string;
  title: string;
  year: number | null;
  media_type: string;
  thumb: string | null;
  summary: string;
  guid?: string;
  existing_status?: "completed" | "downloading" | "importing" | "queued" | "stuck" | "held" | null;
  held_reason?: "quota_exceeded" | "watchlist_cap" | "pending_approval" | null;
  available_on_server?: boolean;
}

export interface AutoSearchPayload {
  title: string;
  media_type?: string | null;
  year?: number | null;
  tmdb_id?: number | null;
  tvdb_id?: number | null;
  season?: number | null;
  episode?: number | null;
  rating_key?: string | null;
  thumb?: string | null;
  search_now?: boolean;
  request_id?: number | null;
}

export interface AutoSearchResult {
  ok: boolean;
  status: string;
  reason_code?: string | null;
  error_code?: string | null;
  message_key?: string | null;
  action: string;
  already_existed: boolean;
  has_file?: boolean;
  search_initiated: boolean;
  message: string;
  created_new?: boolean;
  command_sent?: boolean;
  command_name?: string;
  monitored?: boolean;
  media_type?: string;
  blocked_by_limit?: boolean;
  warning?: string | null;
  warning_code?: string | null;
  diagnostic?: string | null;
  quota?: UserQuotaSummary | null;
  item?: {
    title: string;
    year?: number | null;
    media_type: string;
    season?: number | null;
    episode?: number | null;
  };
}

/** A title the server has, as offered on the Subtitles page. */
export interface SubtitleCandidate {
  key: string;
  media_type: "movie" | "show";
  title: string;
  year: number | null;
  tmdb_id: number | null;
  tvdb_id: number | null;
  has_file: boolean;
  poster: string | null;
  seasons: { season: number; episode_file_count: number; episode_count: number }[];
}

/**
 * Per-episode subtitle state. The lookup states (`requestable`, `in_progress`)
 * and the request states (`queued` … `completed`) share one vocabulary so the
 * same badge component renders both.
 */
export type SubtitleEpisodeState =
  | "available"
  | "requestable"
  | "in_progress"
  | "unavailable"
  | "not_downloaded"
  | "queued"
  | "extracting"
  | "translating"
  | "paused"
  | "completed"
  | "complete"
  | "failed"
  | "errored"
  | "cancelled";

export interface SubtitleEpisode {
  season: number | null;
  episode: number | null;
  title: string | null;
  state: SubtitleEpisodeState;
  source?: "sidecar" | "embedded" | "unknown" | null;
  /** A stable code (`image_subtitles_only`, …) or a file name; never a raw error. */
  detail: string | null;
  error?: string | null;
  logs?: string[];
  progress: number | null;
  /** Lookup, `available` only: who made the Greek subtitle that is there. */
  origin?: "omnisub" | "other" | "embedded" | null;
  /** Lookup, `available` only: whether it could be translated again (null = unknown). */
  retranslatable?: boolean | null;
  /** Request, `queued` only: 1-based place in the translator's line. */
  queue_position?: number | null;
  /** Request: this episode is a new translation of an existing subtitle. */
  retranslate?: boolean;
}

/** Why queued work is not moving: the translator's daily limit, a pause, or it is not running. */
export interface SubtitleThroughput {
  reason: "quota" | "paused" | "stopped" | null;
  paused_until: string | null;
}

export interface SubtitleLookup {
  title: string;
  year: number | null;
  language: string;
  seasons: { season: number; episodes: number; downloaded: number; with_subtitle: number }[];
  summary: Record<string, number>;
  episodes: SubtitleEpisode[];
}

export type SubtitleRequestStatus =
  | "in_progress"
  | "queued"
  | "extracting"
  | "translating"
  | "paused"
  | "cancelled"
  | "failed"
  | "errored"
  | "completed"
  | "complete"
  | "partial"
  | "unavailable";

export interface SubtitleSeasonCount {
  season: number;
  done: number;
  total: number;
}

/** One request — or one whole-show batch — as the Subtitles page shows it. */
export interface SubtitleRequestItem {
  id: number;
  omnisub_id?: string | null;
  omnisub_ids?: string[];
  batch_id: string | null;
  media_type: "movie" | "show";
  title: string;
  year: number | null;
  season: number | null;
  seasons: number[];
  whole_show: boolean;
  poster: string | null;
  language: string;
  retranslate: boolean;
  status: SubtitleRequestStatus;
  stage?: string | null;
  progress?: number | null;
  can_cancel?: boolean;
  total: number;
  done: number;
  summary?: Record<string, number>;
  season_counts?: SubtitleSeasonCount[];
  queue_position?: number | null;
  throughput: SubtitleThroughput;
  error?: string | null;
  logs?: string[];
  /** Finished, and not yet seen on this page. */
  unseen: boolean;
  episodes: SubtitleEpisode[];
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface SubtitleTarget {
  media_type: "movie" | "show";
  title: string;
  year?: number | null;
  tmdb_id?: number | null;
  tvdb_id?: number | null;
  poster?: string | null;
  /** For a show: null = the whole show (request) / a per-season overview (lookup). */
  season?: number | null;
  seasons?: number[] | null;
  episodes?: number[] | null;
  retranslate?: boolean;
}

/**
 * Parse an HTTP `Retry-After` header value into whole non-negative seconds.
 * Supports integer delta-seconds and HTTP-date values; returns `undefined`
 * when the header is missing or invalid.
 */
export function parseRetryAfterHeader(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  }

  // Reject signed or decimal numeric strings so Date.parse cannot misinterpret them.
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    return undefined;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  const deltaMs = parsedMs - nowMs;
  if (deltaMs <= 0) return 0;
  return Math.ceil(deltaMs / 1000);
}

function extractStreamRetryAfter(detail: unknown, response: Response): number | undefined {
  let detailRetry: number | undefined;
  if (detail && typeof detail === "object" && "retry_after" in detail) {
    const raw = (detail as { retry_after?: unknown }).retry_after;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      detailRetry = raw;
    } else if (typeof raw === "string") {
      detailRetry = parseRetryAfterHeader(raw);
    }
  }
  if (typeof detailRetry === "number" && detailRetry > 0) {
    return detailRetry;
  }
  const headerRetry = parseRetryAfterHeader(response.headers?.get?.("Retry-After"));
  if (headerRetry !== undefined) {
    return headerRetry;
  }
  return detailRetry;
}

export type ApiErrorTranslationNamespace =
  | "admin.errors"
  | "requests.errors"
  | "subtitles.errors";

/**
 * Resolve a structured `ApiError.errorCode` against an i18n error catalog,
 * formatting the `service_temporarily_unavailable_retry` variant when a
 * positive `retryAfterSeconds` cooldown is present.
 */
export function resolveApiErrorCodeMessage(
  errorCode: string,
  retryAfterSeconds: number | undefined,
  t: TFunction,
  namespace: ApiErrorTranslationNamespace,
  fallback: string,
): string {
  if (
    errorCode === "service_temporarily_unavailable" &&
    typeof retryAfterSeconds === "number" &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const seconds = Math.floor(retryAfterSeconds);
    const timelessFallback = t(`${namespace}.service_temporarily_unavailable`, {
      defaultValue: fallback,
    });
    return t(`${namespace}.service_temporarily_unavailable_retry`, {
      seconds,
      defaultValue: timelessFallback,
    });
  }
  return t(`${namespace}.${errorCode}`, { defaultValue: fallback });
}

export class ApiError extends Error {
  status: number;
  detail: unknown;
  errorCode?: string;
  retryAfterSeconds?: number;

  constructor(
    status: number,
    detail: unknown,
    errorCode?: string,
    retryAfterSeconds?: number,
  ) {
    super(typeof detail === "string" ? detail : `Request failed (${status})`);
    this.status = status;
    this.detail = detail;
    this.errorCode = errorCode;
    if (
      typeof retryAfterSeconds === "number" &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds >= 0
    ) {
      this.retryAfterSeconds = Math.floor(retryAfterSeconds);
    }
  }
}

function extractErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const rec = body as Record<string, unknown>;
  if (typeof rec.error_code === "string" && rec.error_code) return rec.error_code;
  if (typeof rec.code === "string" && rec.code) return rec.code;
  const detail = rec.detail;
  if (detail && typeof detail === "object") {
    const dRec = detail as Record<string, unknown>;
    if (typeof dRec.error_code === "string" && dRec.error_code) return dRec.error_code;
    if (typeof dRec.code === "string" && dRec.code) return dRec.code;
  }
  return undefined;
}

/**
 * The request never reached the server: offline, DNS failure, or dropped
 * transport connection.
 *
 * Kept distinct from `ApiError` because the two mean opposite things to the
 * caller. A 401 means "your session is gone, sign in again"; a dropped
 * connection means "we don't know anything yet, keep what you have". Treating
 * the second as the first used to sign people out on a flaky train.
 */
export class NetworkError extends Error {
  constructor(message = "network_unavailable") {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * The caller cancelled the request via its `AbortSignal` (for example, a newer
 * search superseded an older one, a season changed, or the component unmounted).
 *
 * Kept distinct from `NetworkError` so callers can silently ignore expected
 * cancellations without surfacing offline banners or error states.
 */
export class RequestAbortedError extends Error {
  constructor(message = "request_aborted") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

/**
 * The client's per-request timeout elapsed before the server responded.
 *
 * Kept distinct from `NetworkError` so a slow server-side mutation does not
 * trigger a false global offline banner and callers can reconcile uncertain
 * server-side state instead of treating the client as disconnected.
 */
export class RequestTimeoutError extends Error {
  timeoutMs?: number;

  constructor(timeoutMs?: number, message = "request_timeout") {
    super(message);
    this.name = "RequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof RequestAbortedError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/** No API call should hang a spinner forever; the hub is on the LAN. */
export const DEFAULT_TIMEOUT_MS = 15_000;
const CONFIRM_DEFAULT_TIMEOUT_MS = 30_000;
/** Multi-step reads chaining Tautulli history with downstream stream or library fan-out. */
export const MULTI_STEP_READ_TIMEOUT_MS = 25_000;
/** Multi-hop mutations chaining Plex Watchlist, Maintainerr, Radarr/Sonarr, qBittorrent, Pulsarr, or retried Web Push. */
export const MULTI_HOP_MUTATION_TIMEOUT_MS = 45_000;
/** Omnisub LOOKUP_TIMEOUT is 60s; allow 10s transport headroom so backend 503s surface cleanly. */
export const SUBTITLE_LOOKUP_TIMEOUT_MS = 70_000;
/** Omnisub CREATE_TIMEOUT is 120s; allow 10s transport headroom. */
export const SUBTITLE_REQUEST_TIMEOUT_MS = 130_000;
/** Subtitle sync/revert operations can take up to 60s on the backend; allow 10s headroom. */
export const SUBTITLE_TIMING_TIMEOUT_MS = 70_000;
export const PLEX_LIBRARIES_TIMEOUT_MS = 25_000;
export const INVITE_USER_TIMEOUT_MS = 75_000;
/** Initial SSE fetch connection/TTFB watchdog for /chat/stream. */
export const CHAT_STREAM_CONNECT_TIMEOUT_MS = 15_000;
/** The connect wait includes sending the request body, and a photo can take a
 *  slow mobile uplink far longer than a line of text. */
export const CHAT_STREAM_IMAGE_CONNECT_TIMEOUT_MS = 90_000;
/** Per-chunk SSE idle-read watchdog (2.5x backend SSE_KEEPALIVE_SECONDS = 12s). */
export const CHAT_STREAM_IDLE_TIMEOUT_MS = 30_000;

const CONFIRM_TIMEOUT_BY_KIND: Partial<Record<ConfirmationKind, number>> = {
  request_media: MULTI_HOP_MUTATION_TIMEOUT_MS,
  download_media: MULTI_HOP_MUTATION_TIMEOUT_MS,
  admin_fix_stuck_download: MULTI_HOP_MUTATION_TIMEOUT_MS,
  request_subtitles: SUBTITLE_REQUEST_TIMEOUT_MS,
  fix_subtitle_timing: SUBTITLE_TIMING_TIMEOUT_MS,
  admin_revert_subtitle_timing: SUBTITLE_TIMING_TIMEOUT_MS,
  admin_invite_plex_user: INVITE_USER_TIMEOUT_MS,
};

export function getConfirmTimeoutMs(kind?: ConfirmationKind): number {
  if (kind && CONFIRM_TIMEOUT_BY_KIND[kind] != null) {
    return CONFIRM_TIMEOUT_BY_KIND[kind]!;
  }
  return CONFIRM_DEFAULT_TIMEOUT_MS;
}

const BASE_PATH = (import.meta.env?.BASE_URL || "/").replace(/\/$/, "");
const API_PREFIX = `${BASE_PATH}/api`;

export interface GetRequestOptions {
  /** Bypass the in-memory response cache and fetch fresh data from the server. */
  force?: boolean;
  /** Optional AbortSignal to cancel the request when superseded or unmounted. */
  signal?: AbortSignal;
  /**
   * How to handle stale-while-revalidate hits (`ttlMs <= age < staleMs`).
   * - `"background"` (default): return cached data immediately and revalidate in the background.
   * - `"await"`: wait for the network revalidation (coalescing with any in-flight request)
   *   and propagate `signal` for abort cancellation. Fresh hits (`age < ttlMs`) still return cached data.
   */
  revalidate?: "background" | "await";
}

export interface ConversationDetailOptions extends GetRequestOptions {
  /** Maximum number of messages to return (backend default 40, bounded 1..100). */
  limit?: number;
  /** Cursor message id; returns messages with id < beforeId. */
  beforeId?: number;
  /** When true, skip localStorage offline fallback on NetworkError and rethrow. */
  skipOfflineCache?: boolean;
}

export interface ConversationMessage {
  id: number;
  role: string;
  content: string;
  tools: { name: string }[];
  widgets?: ChatWidget[];
  options?: ChatOption[];
  confirmations?: PersistedConfirmation[];
  created_at: string;
}

export interface ConversationDetailResponse {
  id: number;
  title: string;
  has_more: boolean;
  next_before_id: number | null;
  messages: ConversationMessage[];
}

interface CachePolicy {
  /** Fresh window (ms): return cached response with zero network request. */
  ttlMs: number;
  /** Stale-while-revalidate window (ms): return cached response and revalidate in background. */
  staleMs: number;
}

interface CacheEntry {
  data: unknown;
  fingerprint: string | null;
  fetchedAt: number;
  ttlMs: number;
  staleMs: number;
}

type CacheListener = (data: unknown) => void;

export const MAX_CACHE_ENTRIES = 100;

// Live data is polled every ~10s; its fresh window only needs to absorb the
// burst of identical calls made when several components mount together, so
// it stays well under the poll cadence. The stale window is what lets a page
// render instantly on return while it revalidates.
const LIVE: CachePolicy = { ttlMs: 4_000, staleMs: 120_000 };
const SLOW: CachePolicy = { ttlMs: 30_000, staleMs: 180_000 };
const STATIC: CachePolicy = { ttlMs: 300_000, staleMs: 600_000 };

/**
 * Per-endpoint fresh (ttlMs) and stale-while-revalidate (staleMs) windows.
 * Caching is opt-in: a GET path not listed here always goes to the network.
 * The `/chat/conversations` summary list and unparameterized
 * `/chat/conversations/:id` thread details are cached with `SLOW` and
 * invalidated by `streamChat` (on `done` or abort/error) and by chat mutations.
 */
const EXACT_CACHE_POLICIES: Record<string, CachePolicy> = {
  "/admin/attention": LIVE,
  "/admin/summary": LIVE,
  "/admin/overview": LIVE,
  "/chat/conversations": SLOW,
  "/status": LIVE,
  "/status/me": LIVE,
  "/status/downloads": LIVE,
  "/status/integrations": LIVE,
  "/status/escalations/mine": SLOW,
  "/status/playback-checkup": { ttlMs: 60_000, staleMs: 300_000 },
  "/admin/sessions": LIVE,
  "/admin/downloads": LIVE,
  "/admin/escalations": LIVE,
  "/admin/approvals": LIVE,
  "/admin/quotas": SLOW,
  "/admin/shared-mutations": SLOW,
  "/admin/requests": SLOW,
  "/admin/users": SLOW,
  "/admin/plex/libraries": STATIC,
  "/requests/me": LIVE,
  "/requests/leaving-soon": { ttlMs: 60_000, staleMs: 300_000 },
  "/requests/upcoming": { ttlMs: 60_000, staleMs: 300_000 },
  "/subtitles/me": LIVE,
  "/subtitles/me?read_only=true": LIVE,
  "/subtitles/recent": { ttlMs: 60_000, staleMs: 300_000 },
  "/subtitles/unseen": SLOW,
  "/config": STATIC,
  "/push/key": STATIC,
};

/**
 * Per-endpoint cache policies for opt-in read-only POST query endpoints.
 * Keys are deterministic query-encoded cache keys built by exported key helpers.
 */
const POST_CACHE_POLICIES: Record<string, CachePolicy> = {
  "/subtitles/lookup": { ttlMs: 60_000, staleMs: 300_000 },
  "/subtitles/search": { ttlMs: 60_000, staleMs: 300_000 },
  "/requests/search": { ttlMs: 60_000, staleMs: 300_000 },
};

/** Build a deterministic cache key for `POST /requests/search` queries. */
export function searchMediaCacheKey(query: string, media_type?: string | null): string {
  const params = new URLSearchParams();
  params.set("q", query.trim().toLowerCase());
  const normalizedType = media_type?.trim().toLowerCase();
  if (normalizedType && normalizedType !== "all") {
    params.set("type", normalizedType);
  }
  return `/requests/search?${params.toString()}`;
}

/** Build a deterministic cache key for `POST /subtitles/search` queries. */
export function searchSubtitleTitlesCacheKey(query: string): string {
  const params = new URLSearchParams();
  params.set("q", query.trim().toLowerCase());
  return `/subtitles/search?${params.toString()}`;
}

/** Build a deterministic cache key for `POST /subtitles/lookup` queries. */
export function subtitleLookupCacheKey(target: SubtitleTarget): string {
  const params = new URLSearchParams();
  params.set("media_type", target.media_type);
  params.set("title", target.title.trim().toLowerCase());
  if (target.year != null) params.set("year", String(target.year));
  if (target.tmdb_id != null) params.set("tmdb_id", String(target.tmdb_id));
  if (target.tvdb_id != null) params.set("tvdb_id", String(target.tvdb_id));
  if (target.season != null) params.set("season", String(target.season));
  if (target.episodes && target.episodes.length > 0) {
    const sortedEpisodes = [...target.episodes].sort((a, b) => a - b);
    params.set("episodes", sortedEpisodes.join(","));
  }
  return `/subtitles/lookup?${params.toString()}`;
}

function normalizeRequestOptions(
  signalOrOptions?: AbortSignal | GetRequestOptions,
): GetRequestOptions | undefined {
  if (!signalOrOptions) return undefined;
  if (signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions };
  }
  return signalOrOptions;
}

interface InFlightEntry<T = unknown> {
  promise: Promise<T>;
  controller: AbortController;
  /** Active callers that have not aborted (including callers without a signal). */
  activeCallers: number;
  /** Whether this in-flight GET was started with `{ force: true }`. */
  forced: boolean;
  /** `cacheEpoch` value when this in-flight GET was started. */
  epoch: number;
}

const responseCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
const cacheListeners = new Map<string, Set<CacheListener>>();
let cacheEpoch = 0;

function getCachePolicy(path: string): CachePolicy | null {
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  if (queryIndex !== -1) {
    const params = new URLSearchParams(path.slice(queryIndex + 1));
    if (params.getAll("force").includes("true")) return null;
  }
  // Never cache authentication endpoints.
  if (pathname.startsWith("/auth/")) return null;
  if (Object.prototype.hasOwnProperty.call(EXACT_CACHE_POLICIES, path)) {
    return EXACT_CACHE_POLICIES[path];
  }
  if (Object.prototype.hasOwnProperty.call(EXACT_CACHE_POLICIES, pathname)) {
    return EXACT_CACHE_POLICIES[pathname];
  }
  if (queryIndex === -1 && /^\/chat\/conversations\/\d+$/.test(pathname)) {
    return SLOW;
  }
  if (pathname.startsWith("/guides")) return STATIC;
  return null;
}

function getPostCachePolicy(path: string): CachePolicy | null {
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  if (Object.prototype.hasOwnProperty.call(POST_CACHE_POLICIES, pathname)) {
    return POST_CACHE_POLICIES[pathname];
  }
  return null;
}

function computePayloadFingerprint(data: unknown): string | null {
  if (data === undefined) return "__undefined__";
  try {
    return JSON.stringify(data) ?? null;
  } catch {
    return null;
  }
}

function notifyCacheListeners(path: string, data: unknown): void {
  const listeners = cacheListeners.get(path);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(data);
    } catch {
      /* Never let a subscriber error break cache writes or API resolution. */
    }
  }
}

interface CacheWriteResult<T> {
  data: T;
  changed: boolean;
}

export function projectOverviewToSummary(
  overview: Partial<AdminOverview>,
  existingMaintenance?: Record<string, boolean>,
): AdminSummary {
  const summary: AdminSummary = {
    open_escalations: Math.max(0, overview.open_escalations ?? 0),
    pending_approvals: Math.max(0, overview.pending_approvals ?? 0),
    stuck_downloads: Math.max(0, overview.stuck_downloads ?? 0),
    active_streams: Math.max(0, overview.active_streams ?? 0),
  };
  if (
    overview.degraded &&
    typeof overview.degraded === "object" &&
    !Array.isArray(overview.degraded)
  ) {
    summary.degraded = overview.degraded;
  }
  let derivedMaintenance: Record<string, boolean> | undefined;
  if (
    overview.services &&
    typeof overview.services === "object" &&
    !Array.isArray(overview.services) &&
    !isDegradedErrorPayload("/status/integrations", overview.services)
  ) {
    const maintenance: Record<string, boolean> = {};
    let hasEntry = false;
    for (const [key, value] of Object.entries(overview.services)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      maintenance[key] = Boolean((value as Partial<IntegrationDiagnostic>).maintenance);
      hasEntry = true;
    }
    if (hasEntry) {
      derivedMaintenance = maintenance;
    }
  }
  if (derivedMaintenance !== undefined) {
    summary.maintenance = derivedMaintenance;
  } else if (existingMaintenance !== undefined) {
    summary.maintenance = existingMaintenance;
  }
  return summary;
}

function refreshCacheEntry<T>(
  path: string,
  existing: CacheEntry,
  policy: CachePolicy,
): CacheWriteResult<T> {
  const now = Date.now();
  // Refresh LRU order by deleting before setting.
  responseCache.delete(path);
  responseCache.set(path, {
    data: existing.data,
    fingerprint: existing.fingerprint,
    fetchedAt: now,
    ttlMs: policy.ttlMs,
    staleMs: policy.staleMs,
  });
  if (path === "/admin/overview") {
    const existingSummary = responseCache.get("/admin/summary");
    if (existingSummary) {
      responseCache.delete("/admin/summary");
      responseCache.set("/admin/summary", {
        ...existingSummary,
        fetchedAt: now,
      });
    }
  }
  if (path === "/admin/overview" || path === "/admin/summary") {
    const existingAttention = responseCache.get("/admin/attention");
    if (existingAttention) {
      responseCache.delete("/admin/attention");
      responseCache.set("/admin/attention", {
        ...existingAttention,
        fetchedAt: now,
      });
    }
  }
  if (path === "/subtitles/me") {
    const readOnlyPath = "/subtitles/me?read_only=true";
    const readOnlyPolicy = EXACT_CACHE_POLICIES[readOnlyPath];
    const existingReadOnly = responseCache.get(readOnlyPath);
    if (
      existingReadOnly &&
      existing.fingerprint !== null &&
      existingReadOnly.fingerprint === existing.fingerprint
    ) {
      responseCache.delete(readOnlyPath);
      responseCache.set(readOnlyPath, {
        ...existingReadOnly,
        fetchedAt: now,
        ttlMs: readOnlyPolicy.ttlMs,
        staleMs: readOnlyPolicy.staleMs,
      });
    } else if (existing.data && typeof existing.data === "object") {
      writeCacheEntry(readOnlyPath, existing.data, readOnlyPolicy, existing.fingerprint);
    }
  }
  return { data: existing.data as T, changed: false };
}

function writeCacheEntry<T>(
  path: string,
  data: T,
  policy: CachePolicy,
  prebuiltFingerprint?: string | null,
): CacheWriteResult<T> {
  const fingerprint =
    prebuiltFingerprint !== undefined ? prebuiltFingerprint : computePayloadFingerprint(data);
  const existing = responseCache.get(path);
  const isUnchanged =
    existing !== undefined &&
    fingerprint !== null &&
    existing.fingerprint !== null &&
    existing.fingerprint === fingerprint;

  if (isUnchanged) {
    return refreshCacheEntry<T>(path, existing, policy);
  }

  // Refresh LRU order by deleting before setting.
  if (existing !== undefined) {
    responseCache.delete(path);
  }
  responseCache.set(path, {
    data,
    fingerprint,
    fetchedAt: Date.now(),
    ttlMs: policy.ttlMs,
    staleMs: policy.staleMs,
  });
  while (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
  notifyCacheListeners(path, data);
  if (
    (path === "/admin/overview" || path === "/admin/summary") &&
    data &&
    typeof data === "object"
  ) {
    const ov = data as Partial<AdminSummary & Pick<AdminOverview, "services">>;
    let crossPopulatedSummary = false;
    if (
      path === "/admin/overview" &&
      (typeof ov.open_escalations === "number" ||
        typeof ov.pending_approvals === "number" ||
        typeof ov.stuck_downloads === "number" ||
        typeof ov.active_streams === "number")
    ) {
      const existingSummary = responseCache.get("/admin/summary")?.data as
        | Partial<AdminSummary>
        | undefined;
      const projectedSummary = projectOverviewToSummary(
        ov as Partial<AdminOverview>,
        existingSummary?.maintenance,
      );
      writeCacheEntry<AdminSummary>(
        "/admin/summary",
        projectedSummary,
        EXACT_CACHE_POLICIES["/admin/summary"],
      );
      crossPopulatedSummary = true;
    }
    if (
      !crossPopulatedSummary &&
      (typeof ov.open_escalations === "number" || typeof ov.pending_approvals === "number")
    ) {
      writeCacheEntry<AdminAttention>(
        "/admin/attention",
        {
          open_escalations: Math.max(0, ov.open_escalations ?? 0),
          pending_approvals: Math.max(0, ov.pending_approvals ?? 0),
        },
        EXACT_CACHE_POLICIES["/admin/attention"],
      );
    }
    if (ov.services && typeof ov.services === "object" && !Array.isArray(ov.services)) {
      if (isDegradedErrorPayload("/status/integrations", ov.services)) {
        responseCache.delete("/status/integrations");
      } else {
        writeCacheEntry<Record<string, IntegrationDiagnostic>>(
          "/status/integrations",
          ov.services,
          EXACT_CACHE_POLICIES["/status/integrations"],
        );
      }
    }
  }
  if (path === "/subtitles/me" && data && typeof data === "object") {
    writeCacheEntry(
      "/subtitles/me?read_only=true",
      data,
      EXACT_CACHE_POLICIES["/subtitles/me?read_only=true"],
      fingerprint,
    );
  }
  return { data, changed: true };
}

/**
 * Synchronously inspect the in-memory cache for a GET path.
 * Returns fresh or stale (within `staleMs`) data so pages can render
 * immediately on remount instead of flashing loading skeletons.
 */
export function peekApiCache<T>(path: string): T | undefined {
  const entry = responseCache.get(path);
  if (!entry) return undefined;
  const age = Date.now() - entry.fetchedAt;
  if (age >= entry.staleMs) {
    responseCache.delete(path);
    return undefined;
  }
  return entry.data as T;
}

function hasNonEmptyRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) return true;
  }
  return false;
}

function isDegradedErrorPayload(path: string, data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  if (pathname === "/admin/plex/libraries" && Boolean(record.libraries_error)) {
    return true;
  }
  if (pathname === "/status/integrations") {
    for (const value of Object.values(record)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (entry.configured !== true || entry.maintenance === true) continue;
      if (entry.reachable === false) return true;
      const breaker = entry.circuit_breaker;
      if (
        breaker &&
        typeof breaker === "object" &&
        !Array.isArray(breaker) &&
        typeof (breaker as Record<string, unknown>).state === "string" &&
        (breaker as Record<string, unknown>).state !== "closed"
      ) {
        return true;
      }
    }
  }
  if (
    pathname === "/admin/overview" &&
    record.services &&
    typeof record.services === "object" &&
    !Array.isArray(record.services) &&
    isDegradedErrorPayload("/status/integrations", record.services)
  ) {
    return true;
  }
  if (pathname === "/admin/quotas" && record.maintenance === true) {
    return true;
  }
  if (hasNonEmptyRecord(record.degraded)) {
    return true;
  }
  if (Array.isArray(record.maintenance) && record.maintenance.length > 0) {
    return true;
  }
  const arrHealth = record.arr_health;
  if (
    arrHealth &&
    typeof arrHealth === "object" &&
    !Array.isArray(arrHealth) &&
    hasNonEmptyRecord((arrHealth as Record<string, unknown>).degraded)
  ) {
    return true;
  }
  if (
    record.available === false &&
    record.maintenance !== true &&
    record.telemetry_state !== "unconfigured"
  ) {
    return true;
  }
  return false;
}

function evictDegradedCacheEntry(cacheKey: string, data: unknown): void {
  responseCache.delete(cacheKey);
  const queryIndex = cacheKey.indexOf("?");
  const pathname = queryIndex === -1 ? cacheKey : cacheKey.slice(0, queryIndex);
  if (pathname === "/admin/overview" && data && typeof data === "object" && !Array.isArray(data)) {
    const services = (data as Record<string, unknown>).services;
    if (
      services &&
      typeof services === "object" &&
      !Array.isArray(services) &&
      isDegradedErrorPayload("/status/integrations", services)
    ) {
      responseCache.delete("/status/integrations");
    }
  }
}

/**
 * Directly update a cached GET entry and notify subscribers.
 * Used e.g. to clear `/subtitles/unseen` to `{ unseen: 0 }` when visiting `/subtitles`.
 */
export function setApiCache<T>(path: string, data: T): void {
  const policy = getCachePolicy(path);
  if (!policy) return;
  if (isDegradedErrorPayload(path, data)) {
    evictDegradedCacheEntry(path, data);
    return;
  }
  writeCacheEntry(path, data, policy);
}

/**
 * Subscribe to updates for a cached GET path.
 * Fires whenever the entry is written via network fetch, background SWR
 * revalidation, `setApiCache`, or cleared via `clearApiCache`.
 */
export function subscribeApiCache<T>(
  path: string,
  listener: (data: T | undefined) => void,
): () => void {
  let set = cacheListeners.get(path);
  if (!set) {
    set = new Set();
    cacheListeners.set(path, set);
  }
  const wrapped: CacheListener = (data) => listener(data as T | undefined);
  set.add(wrapped);
  return () => {
    const current = cacheListeners.get(path);
    if (!current) return;
    current.delete(wrapped);
    if (current.size === 0) cacheListeners.delete(path);
  };
}

/**
 * Remove matching GET cache entries (exact path or prefix ending with `/`)
 * and detach matching in-flight requests so pre-mutation fetches cannot
 * repopulate stale data.
 */
export function invalidateApiCache(targets: string[]): void {
  if (targets.length === 0) return;
  const matches = (key: string) =>
    targets.some((target) =>
      target.endsWith("/") ? key.startsWith(target) : key === target || key.startsWith(`${target}?`),
    );

  for (const key of Array.from(responseCache.keys())) {
    if (matches(key)) {
      responseCache.delete(key);
    }
  }
  for (const key of Array.from(inFlight.keys())) {
    if (matches(key)) {
      inFlight.delete(key);
    }
  }
}

/** Transport-level events emitted by the API client for centralized auth/connectivity handling. */
export type ApiTransportEvent =
  | { type: "offline" }
  | { type: "online" }
  | { type: "reconnect" }
  | { type: "unauthorized"; status: 401; path: string };

type ApiTransportListener = (event: ApiTransportEvent) => void;
const transportListeners = new Set<ApiTransportListener>();
let transportOffline = false;

export interface OfflineSnapshotMeta {
  offline: true;
  savedAt: number;
  path: string;
}

const offlinePayloadMeta = new WeakMap<object, OfflineSnapshotMeta>();
const lastOfflineSnapshotAtByPath = new Map<string, number>();

/** Returns whether the API transport currently considers the hub unreachable. */
export function isTransportOffline(): boolean {
  return transportOffline;
}

/**
 * Returns snapshot freshness metadata if `payload` was served from the
 * persistent offline fallback store, or `null` for live responses.
 */
export function getOfflineSnapshotMeta(payload: unknown): OfflineSnapshotMeta | null {
  if (!payload || typeof payload !== "object") return null;
  return offlinePayloadMeta.get(payload as object) ?? null;
}

/**
 * Returns the `savedAt` timestamp for the most recent offline fallback served
 * for `path` (or `null` once a live response succeeds or cache is cleared).
 */
export function getLastOfflineSnapshotAt(path: string): number | null {
  return lastOfflineSnapshotAtByPath.get(path) ?? null;
}

/** Subscribe to transport-level API events (offline, online, reconnect, HTTP 401). */
export function subscribeApiTransport(listener: ApiTransportListener): () => void {
  transportListeners.add(listener);
  return () => {
    transportListeners.delete(listener);
  };
}

/** Broadcast that connectivity has recovered so active views can reload failed data. */
export function emitConnectivityRecovery(): void {
  emitApiTransport({ type: "reconnect" });
}

function emitApiTransport(event: ApiTransportEvent): void {
  if (event.type === "offline") {
    transportOffline = true;
  } else if (event.type === "online" || event.type === "reconnect" || event.type === "unauthorized") {
    transportOffline = false;
  }
  for (const listener of Array.from(transportListeners)) {
    try {
      listener(event);
    } catch {
      /* isolate listener errors from transport */
    }
  }
}

/** Empty all cached GET responses and detach in-flight GET promises. */
export function clearApiCache(): void {
  cacheEpoch += 1;
  const previouslyCached = Array.from(responseCache.keys());
  responseCache.clear();
  inFlight.clear();
  lastOfflineSnapshotAtByPath.clear();
  clearOfflineStore();
  for (const key of previouslyCached) {
    notifyCacheListeners(key, undefined);
  }
}

const INTEGRATION_SHARED_INVALIDATION_TARGETS: readonly string[] = [
  "/status/integrations",
  "/admin/summary",
  "/admin/overview",
  "/admin/shared-mutations",
  "/status",
];

const INTEGRATION_SERVICE_INVALIDATION_TARGETS: Record<string, readonly string[]> = {
  plex: [
    "/admin/plex/libraries",
    "/requests/me",
    "/requests/upcoming",
    "/requests/leaving-soon",
    "/requests/search",
    "/subtitles/search",
  ],
  tautulli: [
    "/admin/sessions",
    "/status/me",
    "/status/playback-checkup",
    "/subtitles/recent",
  ],
  radarr: [
    "/admin/downloads",
    "/status/downloads",
    "/requests/me",
    "/requests/upcoming",
  ],
  sonarr: [
    "/admin/downloads",
    "/status/downloads",
    "/requests/me",
    "/requests/upcoming",
  ],
  pulsarr: [
    "/admin/attention",
    "/admin/approvals",
    "/admin/quotas",
    "/requests/me",
  ],
  qbittorrent: [
    "/admin/downloads",
    "/status/downloads",
    "/requests/me",
  ],
  omnisub: [
    "/subtitles/me",
    "/subtitles/me?read_only=true",
    "/subtitles/recent",
    "/subtitles/unseen",
    "/subtitles/lookup",
    "/subtitles/search",
  ],
  maintainerr: [
    "/requests/leaving-soon",
  ],
};

function parseIntegrationServiceFromMutationPath(path: string): string | null {
  const prefix = "/admin/integrations/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const slashIdx = rest.indexOf("/");
  const queryIdx = rest.indexOf("?");
  let end = rest.length;
  if (slashIdx !== -1) end = Math.min(end, slashIdx);
  if (queryIdx !== -1) end = Math.min(end, queryIdx);
  const raw = rest.slice(0, end);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).trim().toLowerCase() || null;
  } catch {
    return raw.trim().toLowerCase() || null;
  }
}

function invalidationTargetsForIntegration(service: string | null): string[] {
  const targets = new Set<string>(INTEGRATION_SHARED_INVALIDATION_TARGETS);
  if (
    service &&
    Object.prototype.hasOwnProperty.call(INTEGRATION_SERVICE_INVALIDATION_TARGETS, service)
  ) {
    for (const target of INTEGRATION_SERVICE_INVALIDATION_TARGETS[service]) {
      targets.add(target);
    }
  } else {
    for (const list of Object.values(INTEGRATION_SERVICE_INVALIDATION_TARGETS)) {
      for (const target of list) {
        targets.add(target);
      }
    }
  }
  return Array.from(targets);
}

/** Determine which GET cache keys/prefixes to invalidate after a successful mutation. */
function invalidationTargetsForMutation(path: string, method: string): string[] | "clear_all" {
  if (path === "/auth/logout") return "clear_all";
  if (path === "/auth/me" && method === "PATCH") return ["/guides"];

  // Read-only POST search/lookup endpoints do not mutate server state.
  if (
    path === "/requests/search" ||
    path === "/subtitles/search" ||
    path === "/subtitles/lookup" ||
    path.startsWith("/auth/") ||
    path.startsWith("/push/")
  ) {
    return [];
  }

  if (path.startsWith("/chat/conversations/")) {
    return ["/chat/conversations", path];
  }
  if (path === "/chat/confirm") {
    return [
      "/requests/",
      "/subtitles/",
      "/status",
      "/admin/",
      "/chat/conversations",
      "/chat/conversations/",
    ];
  }
  if (path === "/chat/confirm/cancel") {
    return ["/chat/conversations", "/chat/conversations/"];
  }
  if (path === "/chat/escalate") {
    return [
      "/status/escalations/mine",
      "/admin/escalations",
      "/admin/attention",
      "/admin/summary",
      "/admin/overview",
      "/chat/conversations",
      "/chat/conversations/",
    ];
  }

  if (path === "/requests/watchlist/remove") {
    return ["/requests/me", "/admin/quotas", "/admin/summary", "/admin/overview"];
  }
  if (path === "/requests/leaving-soon/rescue") {
    return ["/requests/leaving-soon", "/requests/me", "/admin/shared-mutations"];
  }
  if (path === "/requests/create") {
    return [
      "/requests/me",
      "/requests/upcoming",
      "/admin/requests",
      "/admin/approvals",
      "/admin/quotas",
      "/admin/attention",
      "/admin/summary",
      "/admin/overview",
    ];
  }
  if (path === "/requests/auto-search") {
    return [
      "/requests/me",
      "/status/downloads",
      "/admin/downloads",
      "/admin/summary",
      "/admin/overview",
    ];
  }
  if (path.startsWith("/requests/") && path.endsWith("/cancel")) {
    return [
      "/requests/me",
      "/status/downloads",
      "/admin/downloads",
      "/admin/requests",
      "/admin/summary",
      "/admin/approvals",
      "/admin/quotas",
      "/admin/attention",
      "/admin/overview",
    ];
  }

  if (path === "/subtitles/request") {
    return [
      "/subtitles/me",
      "/subtitles/me?read_only=true",
      "/subtitles/unseen",
      "/subtitles/recent",
      "/subtitles/lookup",
    ];
  }
  if (path.startsWith("/subtitles/") && path.endsWith("/cancel")) {
    return ["/subtitles/me", "/subtitles/me?read_only=true", "/subtitles/unseen", "/subtitles/lookup"];
  }
  if (path.startsWith("/subtitles/") && path.endsWith("/escalate")) {
    return [
      "/subtitles/me",
      "/subtitles/me?read_only=true",
      "/status/escalations/mine",
      "/admin/escalations",
      "/admin/attention",
      "/admin/summary",
      "/admin/overview",
    ];
  }

  if (path.startsWith("/admin/approvals/")) {
    return [
      "/admin/approvals",
      "/admin/attention",
      "/admin/summary",
      "/admin/overview",
      "/admin/quotas",
      "/requests/me",
    ];
  }
  if (path === "/admin/downloads/remediate") {
    return [
      "/admin/downloads",
      "/status/downloads",
      "/admin/summary",
      "/admin/overview",
      "/requests/me",
    ];
  }
  if (path.startsWith("/admin/shared-mutations/")) {
    return ["/admin/shared-mutations", "/admin/summary", "/admin/overview"];
  }
  if (path.startsWith("/admin/escalations/")) {
    return [
      "/admin/escalations",
      "/admin/attention",
      "/admin/summary",
      "/admin/overview",
      "/status/escalations/mine",
    ];
  }
  if (path.startsWith("/admin/integrations/")) {
    return invalidationTargetsForIntegration(parseIntegrationServiceFromMutationPath(path));
  }
  if (path.startsWith("/admin/users")) {
    return ["/admin/users", "/admin/quotas"];
  }

  return [];
}

type RawGetResult<T> = { kind: "raw"; text: string } | { kind: "parsed"; data: T };

async function fetchOkResponse(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const callerSignal = init?.signal;
  if (callerSignal?.aborted) {
    throw new RequestAbortedError();
  }

  const keepalive = Boolean(init?.keepalive);
  const controller = keepalive ? null : new AbortController();
  let abortedByCaller = false;
  let timedOut = false;

  const onCallerAbort = () => {
    abortedByCaller = true;
    controller?.abort();
  };

  if (callerSignal && controller) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = controller
    ? globalThis.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  let response: Response;
  try {
    const fetchInit: RequestInit = {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...init,
    };
    if (controller) {
      // Composed signal carries both the internal timeout and any caller AbortSignal.
      fetchInit.signal = controller.signal;
    } else if (!callerSignal) {
      delete fetchInit.signal;
    }
    response = await fetch(`${API_PREFIX}${path}`, fetchInit);
  } catch {
    if (abortedByCaller || callerSignal?.aborted) {
      throw new RequestAbortedError();
    }
    if (timedOut) {
      throw new RequestTimeoutError(timeoutMs);
    }
    emitApiTransport({ type: "offline" });
    throw new NetworkError();
  } finally {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
    }
    if (callerSignal && controller) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  if (!response.ok) {
    if (response.status === 401) {
      clearApiCache();
      emitApiTransport({ type: "unauthorized", status: 401, path });
    }
    let detail: unknown = response.statusText;
    let errorCode: string | undefined;
    try {
      const body = await response.json();
      // The service worker answers a failed /api call with this shape rather
      // than letting fetch reject, so unwrap it back into a NetworkError.
      if (response.status === 503 && body?.error === "offline") {
        emitApiTransport({ type: "offline" });
        throw new NetworkError();
      }
      errorCode = extractErrorCode(body);
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    const retryAfterSeconds = parseRetryAfterHeader(response.headers?.get?.("Retry-After"));
    throw new ApiError(response.status, detail, errorCode, retryAfterSeconds);
  }

  emitApiTransport({ type: "online" });
  return response;
}

async function rawRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const response = await fetchOkResponse(path, init, timeoutMs);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function rawGetRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<RawGetResult<T>> {
  const response = await fetchOkResponse(path, init, timeoutMs);
  if (response.status === 204) {
    return { kind: "parsed", data: undefined as T };
  }
  if (typeof response.text === "function") {
    return { kind: "raw", text: await response.text() };
  }
  return { kind: "parsed", data: (await response.json()) as T };
}

function attachCallerToInFlight<T>(
  path: string,
  entry: InFlightEntry<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  entry.activeCallers += 1;
  if (!callerSignal) {
    return entry.promise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let listenerAttached = false;

    const detachAbortListener = () => {
      if (!listenerAttached) return;
      listenerAttached = false;
      callerSignal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      detachAbortListener();
      entry.activeCallers -= 1;
      if (entry.activeCallers <= 0) {
        if (inFlight.get(path) === entry) {
          inFlight.delete(path);
        }
        entry.controller.abort();
      }
      reject(new RequestAbortedError());
    };

    if (callerSignal.aborted) {
      onAbort();
      return;
    }

    callerSignal.addEventListener("abort", onAbort, { once: true });
    listenerAttached = true;

    entry.promise.then(
      (data) => {
        detachAbortListener();
        if (!settled) {
          settled = true;
          resolve(data);
        }
      },
      (err) => {
        detachAbortListener();
        if (!settled) {
          settled = true;
          reject(err);
        }
      },
    );
  });
}

const CHAT_CONVERSATION_DETAIL_RE = /^\/chat\/conversations\/(\d+)$/;

function persistOfflineChatSnapshot(cacheKey: string, data: unknown): void {
  if (cacheKey === "/chat/conversations") {
    saveOfflineConversations(data);
    return;
  }
  const match = CHAT_CONVERSATION_DETAIL_RE.exec(cacheKey);
  if (match) {
    saveOfflineConversation(Number(match[1]), data);
  }
}

function fetchAndCache<T>(
  path: string,
  cacheKey: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  policy: CachePolicy | null,
  callerSignal?: AbortSignal,
  forced: boolean = false,
): Promise<T> {
  const startedEpoch = cacheEpoch;
  const controller = new AbortController();
  const entry: InFlightEntry<T> = {
    promise: null as unknown as Promise<T>,
    controller,
    activeCallers: 0,
    forced,
    epoch: startedEpoch,
  };

  const fetchInit: RequestInit = {
    ...init,
    signal: controller.signal,
  };

  // The raw-text fast path is for plain GETs; POST lookups are keyed by cacheKey.
  const useRawText = policy !== null && cacheKey === path;
  const requestPromise: Promise<RawGetResult<T>> = useRawText
    ? rawGetRequest<T>(path, fetchInit, timeoutMs)
    : rawRequest<T>(path, fetchInit, timeoutMs).then((data) => ({
        kind: "parsed" as const,
        data,
      }));

  entry.promise = requestPromise
    .then((raw) => {
      const canCommit = startedEpoch === cacheEpoch && inFlight.get(cacheKey) === entry;

      if (raw.kind === "raw") {
        const fingerprint = raw.text;
        if (canCommit && policy) {
          const existing = responseCache.get(cacheKey);
          if (
            existing !== undefined &&
            existing.fingerprint !== null &&
            existing.fingerprint === fingerprint
          ) {
            // Because degraded payloads are never stored in responseCache, a
            // matching fingerprint guarantees the response is non-degraded and
            // identical — skip JSON.parse, listener notifications, and
            // redundant offline localStorage writes.
            lastOfflineSnapshotAtByPath.delete(path);
            if (isOfflineEligiblePath(cacheKey)) {
              touchOfflineApiResponse(cacheKey, existing.data);
            }
            return refreshCacheEntry<T>(cacheKey, existing, policy).data;
          }
        }

        const data = JSON.parse(raw.text) as T;
        if (!canCommit) {
          return data;
        }
        const degraded = isDegradedErrorPayload(cacheKey, data);
        let result = data;
        let changed = true;
        if (policy) {
          if (degraded) {
            evictDegradedCacheEntry(cacheKey, data);
            changed = false;
          } else {
            const written = writeCacheEntry(cacheKey, data, policy, fingerprint);
            result = written.data;
            changed = written.changed;
          }
        }
        if (!degraded) {
          if (isOfflineEligiblePath(cacheKey)) {
            if (changed) saveOfflineApiResponse(cacheKey, result);
            else touchOfflineApiResponse(cacheKey, result);
          } else if (changed) {
            persistOfflineChatSnapshot(cacheKey, result);
          }
        }
        lastOfflineSnapshotAtByPath.delete(path);
        return result;
      }

      const data = raw.data;
      if (!canCommit) {
        return data;
      }
      const degraded = isDegradedErrorPayload(cacheKey, data);
      let result = data;
      let changed = true;
      if (policy) {
        if (degraded) {
          evictDegradedCacheEntry(cacheKey, data);
          changed = false;
        } else {
          const written = writeCacheEntry(cacheKey, data, policy);
          result = written.data;
          changed = written.changed;
        }
      }
      if (!degraded) {
        if (isOfflineEligiblePath(cacheKey)) {
          if (changed) saveOfflineApiResponse(cacheKey, result);
          else touchOfflineApiResponse(cacheKey, result);
        } else if (changed) {
          persistOfflineChatSnapshot(cacheKey, result);
        }
      }
      lastOfflineSnapshotAtByPath.delete(path);
      return result;
    })
    .finally(() => {
      if (inFlight.get(cacheKey) === entry) {
        inFlight.delete(cacheKey);
      }
    });

  inFlight.set(cacheKey, entry);
  return attachCallerToInFlight(cacheKey, entry, callerSignal);
}

async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  options?: GetRequestOptions,
  cacheKey?: string,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const callerSignal = options?.signal ?? init?.signal ?? undefined;

  if (callerSignal?.aborted) {
    throw new RequestAbortedError();
  }

  const postPolicy =
    method === "POST" && cacheKey !== undefined ? getPostCachePolicy(path) : null;

  if (method === "GET" || postPolicy !== null) {
    const force = Boolean(options?.force);
    const revalidate = options?.revalidate ?? "background";
    const effectiveKey = method === "GET" ? path : cacheKey!;
    const policy = method === "GET" ? getCachePolicy(path) : postPolicy;

    if (!force && policy) {
      const entry = responseCache.get(effectiveKey);
      if (entry) {
        const age = Date.now() - entry.fetchedAt;
        if (age < entry.ttlMs) {
          // Fresh hit: refresh LRU recency and return immediately with zero network call.
          responseCache.delete(effectiveKey);
          responseCache.set(effectiveKey, entry);
          return entry.data as T;
        }
        if (age < entry.staleMs) {
          if (revalidate === "background") {
            // Stale hit: return cached data immediately and revalidate in background.
            responseCache.delete(effectiveKey);
            responseCache.set(effectiveKey, entry);
            if (!inFlight.has(effectiveKey)) {
              void fetchAndCache<T>(path, effectiveKey, init, timeoutMs, policy).catch(
                () => undefined,
              );
            }
            return entry.data as T;
          }
          // `revalidate: "await"`: keep the stale cache entry intact (so peekApiCache
          // and concurrent background callers still see it while revalidating) and
          // fall through to `inFlight` coalescing + `fetchAndCache` with `callerSignal`.
        } else {
          responseCache.delete(effectiveKey);
        }
      }
    }

    const existing = inFlight.get(effectiveKey);
    const pending =
      existing && (!force || (existing.forced && existing.epoch === cacheEpoch))
        ? attachCallerToInFlight(effectiveKey, existing as InFlightEntry<T>, callerSignal)
        : fetchAndCache<T>(path, effectiveKey, init, timeoutMs, policy, callerSignal, force);

    if (method === "GET" && isOfflineEligiblePath(path)) {
      return pending.catch((error: unknown) => {
        if (error instanceof NetworkError) {
          const fallback = readOfflineApiSnapshot<T>(path);
          if (fallback !== null) {
            lastOfflineSnapshotAtByPath.set(path, fallback.savedAt);
            if (fallback.data && typeof fallback.data === "object") {
              offlinePayloadMeta.set(fallback.data as object, {
                offline: true,
                savedAt: fallback.savedAt,
                path,
              });
            }
            return fallback.data;
          }
        }
        throw error;
      });
    }

    return pending;
  }

  const effectiveInit = callerSignal ? { ...init, signal: callerSignal } : init;
  const result = await rawRequest<T>(path, effectiveInit, timeoutMs);
  const targets = invalidationTargetsForMutation(path, method);
  if (targets === "clear_all") {
    clearApiCache();
  } else if (targets.length > 0) {
    invalidateApiCache(targets);
  }
  return result;
}

/**
 * `/auth/claim` answers 202 while the user has not approved the PIN in Plex
 * yet. 202 is a success status, so `request()` would hand that body back as if
 * it were a `User` and the caller would stop polling on the very first tick —
 * which is why signing in only worked if you approved within two seconds.
 * This returns the pending state explicitly instead.
 */
export const PIN_PENDING = "pin_pending" as const;

async function claimLogin(): Promise<User | typeof PIN_PENDING> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}/auth/claim`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
    });
  } catch {
    if (timedOut) {
      throw new RequestTimeoutError(DEFAULT_TIMEOUT_MS);
    }
    emitApiTransport({ type: "offline" });
    throw new NetworkError();
  } finally {
    globalThis.clearTimeout(timer);
  }

  if (response.status === 202) {
    emitApiTransport({ type: "online" });
    return PIN_PENDING;
  }

  if (!response.ok) {
    let detail: unknown = response.statusText;
    let errorCode: string | undefined;
    try {
      const body = await response.json();
      if (response.status === 503 && body?.error === "offline") {
        emitApiTransport({ type: "offline" });
        throw new NetworkError();
      }
      errorCode = extractErrorCode(body);
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    const retryAfterSeconds = parseRetryAfterHeader(response.headers?.get?.("Retry-After"));
    throw new ApiError(response.status, detail, errorCode, retryAfterSeconds);
  }

  emitApiTransport({ type: "online" });
  return (await response.json()) as User;
}

export const api = {
  // --- app ----------------------------------------------------------------
  config: (options?: GetRequestOptions) =>
    request<AppConfig>("/config", undefined, DEFAULT_TIMEOUT_MS, options),

  pulse: (options?: GetRequestOptions) =>
    request<PulseResponse>("/pulse", undefined, DEFAULT_TIMEOUT_MS, {
      ...options,
      force: true,
    }),

  // --- auth ---------------------------------------------------------------
  startLogin: () => request<{ auth_url: string }>("/auth/pin", { method: "POST" }),
  claimLogin: claimLogin,
  me: (signal?: AbortSignal) => request<User>("/auth/me", signal ? { signal } : undefined),
  setLocale: (locale: string) =>
    request<User>("/auth/me", { method: "PATCH", body: JSON.stringify({ locale }) }),
  logout: () => request<{ status: string }>("/auth/logout", { method: "POST" }),

  // --- status -------------------------------------------------------------
  myStatus: (options?: GetRequestOptions) =>
    request<{
      available: boolean;
      sessions: PlaybackSession[];
      maintenance?: boolean;
      reason?: string;
      retry_after?: number;
    }>(
      "/status/me",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ),
  playbackCheckup: (options?: GetRequestOptions) =>
    request<{ issue: PlaybackCheckupIssue | null }>(
      "/status/playback-checkup",
      undefined,
      MULTI_STEP_READ_TIMEOUT_MS,
      options,
    ),
  myEscalations: (options?: GetRequestOptions) =>
    request<{ escalations: UserEscalation[] }>(
      "/status/escalations/mine",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ),
  downloads: (options?: GetRequestOptions) =>
    request<DownloadTelemetry>("/status/downloads", undefined, DEFAULT_TIMEOUT_MS, options),
  /** `force` re-probes every upstream server-side and bypasses the client cache. */
  integrations: (
    force = false,
    signalOrOptions?: AbortSignal | Omit<GetRequestOptions, "force">,
  ) => {
    // A forced re-probe answers on its own URL; drop the plain entry and the
    // overview summary too so subsequent reads cannot hand back pre-probe health.
    if (force) invalidateApiCache(["/status/integrations", "/admin/summary", "/admin/overview"]);
    const signal =
      signalOrOptions instanceof AbortSignal ? signalOrOptions : signalOrOptions?.signal;
    const revalidate =
      signalOrOptions instanceof AbortSignal ? undefined : signalOrOptions?.revalidate;
    const reqOptions: GetRequestOptions | undefined =
      force || signal || revalidate
        ? { force: force || undefined, signal, revalidate }
        : undefined;
    const startedEpoch = cacheEpoch;
    return request<Record<string, IntegrationDiagnostic>>(
      force ? "/status/integrations?force=true" : "/status/integrations",
      undefined,
      DEFAULT_TIMEOUT_MS,
      reqOptions,
    ).then((data) => {
      if (
        force &&
        startedEpoch === cacheEpoch &&
        data &&
        typeof data === "object" &&
        !Array.isArray(data)
      ) {
        if (isDegradedErrorPayload("/status/integrations", data)) {
          responseCache.delete("/status/integrations");
        } else {
          writeCacheEntry<Record<string, IntegrationDiagnostic>>(
            "/status/integrations",
            data,
            EXACT_CACHE_POLICIES["/status/integrations"],
          );
        }
      }
      return data;
    });
  },

  // --- chat ---------------------------------------------------------------
  conversations: (
    options?: GetRequestOptions,
  ): Promise<{
    conversations: { id: number; title: string; updated_at: string }[];
    fromOfflineCache?: boolean;
  }> =>
    request<{ conversations: { id: number; title: string; updated_at: string }[] }>(
      "/chat/conversations",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ).catch((error: unknown) => {
      if (error instanceof NetworkError) {
        const cached = readOfflineConversations<{
          conversations: { id: number; title: string; updated_at: string }[];
        }>();
        if (cached !== null) {
          return { ...cached, fromOfflineCache: true };
        }
      }
      throw error;
    }),
  conversation: (id: number, options?: ConversationDetailOptions) => {
    const params = new URLSearchParams();
    if (options?.limit != null) params.set("limit", String(options.limit));
    if (options?.beforeId != null) params.set("before_id", String(options.beforeId));
    const qs = params.toString();
    const requestOptions: GetRequestOptions | undefined =
      options &&
      (options.force !== undefined ||
        options.skipOfflineCache ||
        options.signal !== undefined ||
        options.revalidate !== undefined)
        ? {
            // A caller that refuses the saved copy needs the live answer too.
            force: options.force || options.skipOfflineCache,
            signal: options.signal,
            revalidate: options.revalidate,
          }
        : undefined;
    const isLatestPage = options?.beforeId == null;
    return request<ConversationDetailResponse>(
      qs ? `/chat/conversations/${id}?${qs}` : `/chat/conversations/${id}`,
      undefined,
      DEFAULT_TIMEOUT_MS,
      requestOptions,
    ).catch((error: unknown) => {
      if (isLatestPage && !options?.skipOfflineCache && error instanceof NetworkError) {
        const cached = readOfflineConversation<ConversationDetailResponse>(id);
        if (cached !== null) {
          return cached;
        }
      }
      throw error;
    });
  },
  deleteConversation: (id: number, options?: { keepalive?: boolean }) =>
    request<{ status: string }>(`/chat/conversations/${id}`, {
      method: "DELETE",
      ...(options?.keepalive ? { keepalive: true } : {}),
    }).then((res) => {
      removeOfflineConversation(id);
      return res;
    }),
  confirm: (token: string, ratingKey?: string, kind?: ConfirmationKind) =>
    // offer_push: a subtitle request went through and this account has no device
    // set up for notifications yet.
    request<{
      ok: boolean;
      message: string;
      offer_push?: boolean;
      retryable?: boolean;
      in_progress?: boolean;
      maintenance?: boolean;
      circuit_breaker_open?: boolean;
      retry_after?: number;
      error_code?: string;
      error_params?: Record<string, string | number>;
    }>(
      "/chat/confirm",
      {
        method: "POST",
        body: JSON.stringify({ token, rating_key: ratingKey ?? null }),
      },
      getConfirmTimeoutMs(kind),
    ),
  cancelChatConfirmation: (token: string) =>
    request<{ ok: boolean; cancelled?: boolean; message: string }>("/chat/confirm/cancel", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  escalationPreview: (signal?: AbortSignal) =>
    request<{
      severity?: string;
      session_count?: number;
      active_stream?: {
        title?: string;
        player?: string;
        is_transcoding?: boolean;
      } | null;
    }>("/chat/escalation-preview", { signal }),
  submitEscalation: (summary: string, conversationId?: number | null) =>
    request<{
      ok: boolean;
      message: string;
      conversation_id: number | null;
    }>("/chat/escalate", {
      method: "POST",
      body: JSON.stringify({
        summary,
        conversation_id: conversationId ?? null,
      }),
    }),

  // --- requests -----------------------------------------------------------
  myRequests: (
    options?: GetRequestOptions & {
      limit?: number;
      offset?: number;
      scope?: "full" | "live";
    },
  ) => {
    const { limit, offset, scope, ...reqOptions } = options ?? {};
    const qs = new URLSearchParams();
    if (limit != null) qs.set("limit", String(limit));
    if (offset != null && offset > 0) qs.set("offset", String(offset));
    if (scope === "live") qs.set("scope", "live");
    const suffix = qs.toString();
    const path = suffix ? `/requests/me?${suffix}` : "/requests/me";
    return request<
      {
        requests: UserRequestItem[];
        quota?: UserQuotaSummary | null;
        has_more?: boolean;
        scope?: "full" | "live";
      } & ServiceHealthMeta
    >(
      path,
      undefined,
      DEFAULT_TIMEOUT_MS,
      Object.keys(reqOptions).length > 0 ? reqOptions : undefined,
    );
  },
  removeWatchlistItem: (
    ratingKey: string,
    title?: string,
    options?: { keepalive?: boolean },
  ) =>
    request<{ ok: boolean; rating_key: string; quota?: UserQuotaSummary | null }>(
      "/requests/watchlist/remove",
      {
        method: "POST",
        body: JSON.stringify({ rating_key: ratingKey, title: title ?? null }),
        ...(options?.keepalive ? { keepalive: true } : {}),
      },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
  leavingSoon: (options?: GetRequestOptions) =>
    request<
      {
        configured: boolean;
        items: LeavingSoonItem[];
      } & ServiceHealthMeta
    >(
      "/requests/leaving-soon",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ),
  rescueLeavingSoon: (payload: {
    media_server_id: string;
    collection_id: number;
    title?: string | null;
  }) =>
    request<{ ok: boolean; media_server_id: string; collection_id: number }>(
      "/requests/leaving-soon/rescue",
      { method: "POST", body: JSON.stringify(payload) },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
  searchMedia: (
    query: string,
    media_type?: string,
    signalOrOptions?: AbortSignal | GetRequestOptions,
  ) =>
    request<{
      candidates: RequestSearchCandidate[];
      degraded?: Record<string, string>;
      maintenance?: string[];
    }>(
      "/requests/search",
      {
        method: "POST",
        body: JSON.stringify({ query, media_type: media_type ?? null }),
      },
      DEFAULT_TIMEOUT_MS,
      normalizeRequestOptions(signalOrOptions),
      searchMediaCacheKey(query, media_type),
    ),
  createRequest: (payload: {
    rating_key: string;
    title: string;
    media_type: string;
    year?: number | null;
    thumb?: string | null;
  }) =>
    request<{
      ok: boolean;
      status?: string;
      reason_code?: string | null;
      message_key?: string | null;
      message?: string;
      request_id?: number;
      request?: UserRequestItem;
      arr_status?: AutoSearchResult | null;
      quota_exceeded?: boolean;
      limit_message?: string | null;
      quota?: UserQuotaSummary | null;
    }>(
      "/requests/create",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
  autoSearch: (payload: AutoSearchPayload) =>
    request<AutoSearchResult>(
      "/requests/auto-search",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
  cancelRequest: (requestId: string | number) =>
    request<{
      ok: boolean;
      id?: string;
      status: string;
      partial_failure?: boolean;
      warning?: string | null;
      failed_services?: string[];
      maintenance_services?: string[];
      message_key?: string | null;
      message?: string;
    }>(
      `/requests/${requestId}/cancel`,
      {
        method: "POST",
      },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),

  // --- subtitles ----------------------------------------------------------
  mySubtitles: (options?: GetRequestOptions & { readOnly?: boolean }) => {
    const { readOnly, ...getOptions } = options ?? {};
    const path = readOnly ? "/subtitles/me?read_only=true" : "/subtitles/me";
    return request<
      {
        configured: boolean;
        language: string;
        requests: SubtitleRequestItem[];
      } & ServiceHealthMeta
    >(
      path,
      undefined,
      DEFAULT_TIMEOUT_MS,
      Object.keys(getOptions).length > 0 ? getOptions : undefined,
    );
  },
  subtitleRequest: (requestId: number, signal?: AbortSignal) =>
    request<{
      request: SubtitleRequestItem;
    }>(`/subtitles/${requestId}`, signal ? { signal } : undefined),
  recentSubtitles: (options?: GetRequestOptions) =>
    request<{ items: SubtitleCandidate[] } & ServiceHealthMeta>(
      "/subtitles/recent",
      undefined,
      MULTI_STEP_READ_TIMEOUT_MS,
      options,
    ),
  /** Finished requests not yet looked at — the Subtitles tab badge. */
  unseenSubtitles: (options?: GetRequestOptions) =>
    request<{ unseen: number }>("/subtitles/unseen", undefined, DEFAULT_TIMEOUT_MS, options),
  searchSubtitleTitles: (
    query: string,
    signalOrOptions?: AbortSignal | GetRequestOptions,
  ) =>
    request<{ candidates: SubtitleCandidate[] } & ServiceHealthMeta>(
      "/subtitles/search",
      {
        method: "POST",
        body: JSON.stringify({ query }),
      },
      DEFAULT_TIMEOUT_MS,
      normalizeRequestOptions(signalOrOptions),
      searchSubtitleTitlesCacheKey(query),
    ),
  // Omnisub may probe the video files over the network before answering (60s backend limit + 10s headroom).
  lookupSubtitles: (
    target: SubtitleTarget,
    signalOrOptions?: AbortSignal | GetRequestOptions,
  ) =>
    request<SubtitleLookup>(
      "/subtitles/lookup",
      { method: "POST", body: JSON.stringify(target) },
      SUBTITLE_LOOKUP_TIMEOUT_MS,
      normalizeRequestOptions(signalOrOptions),
      subtitleLookupCacheKey(target),
    ),
  // Syncs and probes the requested episodes before answering (120s backend limit + 10s headroom).
  requestSubtitles: (target: SubtitleTarget) =>
    request<{
      ok: boolean;
      duplicate: boolean;
      message: string;
      request: SubtitleRequestItem;
    }>(
      "/subtitles/request",
      { method: "POST", body: JSON.stringify(target) },
      SUBTITLE_REQUEST_TIMEOUT_MS,
    ),
  cancelSubtitles: (requestId: number) =>
    request<
      {
        ok: boolean;
        request: SubtitleRequestItem;
        partial?: boolean;
        cancelled_count?: number;
        failed_count?: number;
        cancelled_seasons?: number[];
        failed_seasons?: number[];
        message?: string;
      } & ServiceHealthMeta
    >(`/subtitles/${requestId}/cancel`, { method: "POST" }, MULTI_HOP_MUTATION_TIMEOUT_MS),
  escalateSubtitleRequest: (requestId: number, message: string) =>
    request<{
      ok: boolean;
      delivered: boolean;
      escalation_id: number;
      message: string;
    }>(`/subtitles/${requestId}/escalate`, {
      method: "POST",
      body: JSON.stringify({ message }),
    }),

  // --- admin --------------------------------------------------------------
  adminAttention: (options?: GetRequestOptions) =>
    request<AdminAttention>("/admin/attention", undefined, DEFAULT_TIMEOUT_MS, options),
  adminSummary: (options?: GetRequestOptions) =>
    request<AdminSummary>("/admin/summary", undefined, DEFAULT_TIMEOUT_MS, options),
  adminOverview: (options?: GetRequestOptions) =>
    request<AdminOverview>("/admin/overview", undefined, DEFAULT_TIMEOUT_MS, options),
  testIntegration: (service: string) =>
    request<IntegrationDiagnostic & { ok: boolean; service: string }>(
      `/admin/integrations/${encodeURIComponent(service)}/test`,
      { method: "POST" },
    ),
  resetIntegrationBreaker: (service: string) =>
    request<{
      ok: boolean;
      service: string;
      previous_state: string;
      status: IntegrationDiagnostic;
    }>(`/admin/integrations/${encodeURIComponent(service)}/reset-breaker`, {
      method: "POST",
    }),
  setIntegrationMaintenance: (service: string, maintenance: boolean) =>
    request<{
      ok: boolean;
      service: string;
      maintenance: boolean;
      status: IntegrationDiagnostic;
    }>(`/admin/integrations/${encodeURIComponent(service)}`, {
      method: "PATCH",
      body: JSON.stringify({ maintenance }),
    }),
  adminSessions: (options?: GetRequestOptions) =>
    request<AdminSessionsResponse>("/admin/sessions", undefined, DEFAULT_TIMEOUT_MS, options),
  adminApprovals: (options?: GetRequestOptions) =>
    request<AdminApprovalsResponse>("/admin/approvals", undefined, DEFAULT_TIMEOUT_MS, options),
  approvePulsarrRequest: (requestId: string, notes?: string) =>
    request<AdminApprovalDecisionResponse>(`/admin/approvals/${requestId}/approve`, {
      method: "POST",
      body: JSON.stringify(notes?.trim() ? { notes: notes.trim() } : {}),
    }),
  rejectPulsarrRequest: (requestId: string, notes?: string) =>
    request<AdminApprovalDecisionResponse>(`/admin/approvals/${requestId}/reject`, {
      method: "POST",
      body: JSON.stringify(notes?.trim() ? { notes: notes.trim() } : {}),
    }),
  adminQuotas: (options?: GetRequestOptions) =>
    request<AdminQuotasResponse>("/admin/quotas", undefined, DEFAULT_TIMEOUT_MS, options),
  adminDownloads: (options?: GetRequestOptions) =>
    request<DownloadTelemetry>("/admin/downloads", undefined, DEFAULT_TIMEOUT_MS, options),
  remediateDownload: (payload: DownloadRemediatePayload) =>
    request<DownloadRemediateResponse>(
      "/admin/downloads/remediate",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
  adminSharedMutations: (options?: GetRequestOptions) =>
    request<{ mutations: SharedMutationItem[] }>(
      "/admin/shared-mutations",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ),
  revertSharedMutation: (auditId: number) =>
    request<RevertSharedMutationResponse>(
      `/admin/shared-mutations/${auditId}/revert`,
      { method: "POST" },
      SUBTITLE_TIMING_TIMEOUT_MS,
    ),
  escalations: (options?: GetRequestOptions) =>
    request<{ escalations: AdminEscalation[] }>(
      "/admin/escalations",
      undefined,
      DEFAULT_TIMEOUT_MS,
      options,
    ),
  updateEscalation: (id: number, status: string, reply?: string | null) =>
    request<{ status: string; admin_reply?: string | null; replied_at?: string | null }>(
      `/admin/escalations/${id}`,
      {
        method: "PATCH",
        body: JSON.stringify(reply?.trim() ? { status, reply: reply.trim() } : { status }),
      },
    ),
  requestAudit: (options?: GetRequestOptions) =>
    request<{ requests: AdminRequest[] }>("/admin/requests", undefined, DEFAULT_TIMEOUT_MS, options),
  adminUsers: (options?: GetRequestOptions) =>
    request<{ users: AdminUser[] }>("/admin/users", undefined, DEFAULT_TIMEOUT_MS, options),
  updateAdminUser: (userId: number, payload: { can_request: boolean }) =>
    request<{ ok: boolean; user: AdminUser }>(`/admin/users/${userId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  // Backend plex.tv library fetch has a 15s upstream timeout; allow transport headroom.
  plexLibraries: (options?: GetRequestOptions) =>
    request<PlexLibrariesResponse>(
      "/admin/plex/libraries",
      undefined,
      PLEX_LIBRARIES_TIMEOUT_MS,
      options,
    ),
  // Chains 15s library fetch, 20s Plex invite POST, 15s fallback lookup, and 15s SMTP send.
  inviteUser: (payload: InviteUserPayload) =>
    request<InviteUserResponse>(
      "/admin/users/invite",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      INVITE_USER_TIMEOUT_MS,
    ),

  // --- push notifications -------------------------------------------------
  pushKey: (options?: GetRequestOptions) =>
    request<{ public_key: string }>("/push/key", undefined, DEFAULT_TIMEOUT_MS, options),
  pushSubscribe: (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    request<{ status: string }>("/push/subscribe", {
      method: "POST",
      body: JSON.stringify(subscription),
    }),
  pushUnsubscribe: (endpoint: string) =>
    request<{ status: string }>("/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  pushTest: () =>
    request<{ delivered: number }>(
      "/push/test",
      { method: "POST" },
      MULTI_HOP_MUTATION_TIMEOUT_MS,
    ),
};

export interface AdminAttention {
  open_escalations: number;
  pending_approvals: number;
  degraded?: Record<string, string>;
  maintenance?: string[];
}

export interface AdminSummary {
  open_escalations: number;
  pending_approvals: number;
  stuck_downloads: number;
  active_streams: number;
  degraded?: Record<string, string>;
  maintenance?: Record<string, boolean>;
}

export interface AdminOverview {
  open_escalations: number;
  unresolved_escalations: number;
  pending_approvals: number;
  stuck_downloads: number;
  active_streams: number;
  services: Record<string, IntegrationDiagnostic>;
  disks: DiskMetric[];
  arr_health: ArrHealthSummary;
  degraded?: Record<string, string>;
}

export interface AdminSessionsResponse {
  available: boolean;
  maintenance?: boolean;
  sessions: PlaybackSession[];
  server_load: ServerLoad | null;
}

export interface AdminApprovalItem {
  id: string;
  user_id?: string | null;
  username?: string | null;
  requester?: string | null;
  title: string;
  media_type: string;
  rating_key?: string | null;
  status: string;
  reason?: string | null;
  notes?: string | null;
  thumb?: string | null;
  created_at?: string | null;
  expires_at?: string | null;
}

export interface AdminApprovalsResponse {
  configured: boolean;
  maintenance?: boolean;
  approvals: AdminApprovalItem[];
  stats: Record<string, unknown>;
  degraded?: Record<string, string>;
}

export interface AdminApprovalDecisionResponse {
  ok: boolean;
  request_id: string;
  decision: string;
  result?: unknown;
}

export interface AdminQuotaUser {
  user_id: number;
  username: string;
  role?: string;
  pulsarr_user_id: string | null;
  can_request: boolean;
  quota: UserQuotaSummary | null;
  pending_held?: { movie: number; show: number };
}

export interface AdminQuotasResponse {
  configured: boolean;
  maintenance?: boolean;
  users: AdminQuotaUser[];
  degraded?: Record<string, string>;
}

export interface DownloadRemediatePayload {
  action: "blocklist_and_research" | "resume_torrent" | "reannounce_torrent";
  queue_id?: number | null;
  queue_ids?: number[] | null;
  item_id?: number | null;
  episode_ids?: number[] | null;
  torrent_hash?: string | null;
  media_type?: string | null;
  title?: string | null;
}

export interface DownloadRemediateResponse {
  ok: boolean;
  action: string;
  service?: string;
  hash?: string;
  queue_id?: number;
  queue_ids?: number[];
  item_id?: number | null;
  deleted?: boolean;
  searched?: boolean;
}

export interface SharedMutationItem {
  id: number;
  user_id: number;
  username: string;
  kind: string;
  title: string;
  media_type: string | null;
  detail: unknown;
  revert_data: unknown;
  reverted_at: string | null;
  reverted_by_user_id: number | null;
  reverted_by_username: string | null;
  created_at: string;
}

export interface RevertSharedMutationResponse {
  ok: boolean;
  audit_id: number;
  offset_ms: number;
  reverted_at: string;
  reverted_by_user_id: number | null;
  result?: unknown;
}

export interface AdminEscalation {
  id: number;
  user: string;
  summary: string;
  status: string;
  admin_reply?: string | null;
  replied_at?: string | null;
  context: {
    sessions?: PlaybackSession[];
    server_load?: ServerLoad;
    degraded?: Record<string, string>;
    maintenance?: string[];
    retry_after?: number;
  };
  conversation_id?: number | null;
  created_at: string;
}

export interface AdminRequest {
  id: number;
  user: string;
  title: string;
  media_type: string;
  result: string;
  detail: string | null;
  created_at: string;
}

export interface AdminUser {
  id: number;
  username: string;
  role: string;
  locale: string;
  can_request: boolean;
  linked: { tautulli: boolean; pulsarr: boolean; plex_token: boolean };
  last_seen_at: string;
}

export interface PlexLibrarySection {
  id: number;
  key: number | null;
  title: string;
  type: string;
  default_selected: boolean;
}

export interface PlexLibrariesError {
  error_code: string;
  detail?: string | null;
  retry_after?: number | null;
}

export interface PlexLibrariesResponse {
  libraries: PlexLibrarySection[];
  email_configured: boolean;
  libraries_error?: PlexLibrariesError | null;
}

export interface InviteUserPayload {
  identifier: string;
  email?: string | null;
  library_section_ids?: number[] | null;
  send_plex_invite: boolean;
  send_welcome_email: boolean;
  locale?: "el" | "en" | null;
}

export interface InviteUserResponse {
  ok: boolean;
  plex_invited: boolean;
  plex_status: string | null;
  resolved_username: string | null;
  resolved_email: string | null;
  email_sent: boolean;
  email_reason: string | null;
}

/** What the assistant's search card shows before the user confirms a kickstart. */
export interface DownloadConfirmation {
  title: string;
  year: number | null;
  media_type: "movie" | "show";
  season: number | null;
  episode: number | null;
  in_library: boolean;
}

/** What the assistant's subtitle card shows before the user confirms. */
export interface SubtitleConfirmation {
  title: string;
  year: number | null;
  media_type: "movie" | "show";
  poster: string | null;
  season: number | null;
  episodes: number[] | null;
  language: string;
  skipped: Record<string, number>;
  retranslate?: boolean;
  whole_show?: boolean;
  /** Whole show: the seasons it covers and how many episodes in each. */
  seasons?: { season: number; episodes: number }[];
  total?: number | null;
  /** Retranslation: episodes redone, gaps filled, foreign files replaced, sidecars added beside a built-in track. */
  redo?: number;
  gaps?: number;
  replaces_other?: number;
  beside_embedded?: number;
}

/** What the assistant's timing-fix card shows before the user confirms. */
export interface TimingConfirmation {
  title: string;
  year: number | null;
  media_type: "movie" | "show";
  poster: string | null;
  season: number | null;
  episode: number | null;
  /** What the subtitles did: came before the speech, or after it. */
  direction: "early" | "late";
  amount_ms: number;
}

export interface RemoveWatchlistConfirmation {
  title: string;
  year: number | null;
  media_type: string;
  rating_key: string;
  thumb: string | null;
}

export interface QuotaWarning {
  exceeded: boolean;
  used: number;
  limit: number | null;
  reset_date?: string | null;
  watchlist_cap_exceeded: boolean;
}

export interface ChatOptionObject {
  label: string;
  prompt?: string;
  intent?: "solved" | "failed" | "escalate" | "prompt" | "other";
}

export type ChatOption = string | ChatOptionObject;

export interface MediaTrackVideo {
  codec?: string | null;
  resolution?: string | null;
  bitrate?: number | null;
  color_trc?: string | null;
  dovi?: boolean;
  hdr?: boolean;
}

export interface MediaTrackStream {
  language?: string | null;
  language_code?: string | null;
  codec?: string | null;
  channels?: number | null;
  forced?: boolean;
  external?: boolean;
  title?: string | null;
  selected?: boolean;
}

export interface AdminApprovalConfirmation {
  request_id: string;
  decision: "approve" | "reject" | string;
  title?: string | null;
  media_type?: string | null;
  requester?: string | null;
  notes?: string | null;
}

export interface AdminRemediateDownloadConfirmation {
  title: string;
  action: "blocklist_and_research" | "resume_torrent" | "reannounce_torrent" | string;
  media_type?: string | null;
  reason?: string | null;
  queue_id?: number | null;
  torrent_hash?: string | null;
}

export interface AdminReplyEscalationConfirmation {
  escalation_id: number;
  user?: string | null;
  summary?: string | null;
  status: string;
  reply?: string | null;
}

export interface AdminInviteUserConfirmation {
  identifier: string;
  email?: string | null;
  send_plex_invite: boolean;
  send_welcome_email: boolean;
  libraries?: string[];
}

export interface AdminRevertTimingConfirmation {
  audit_id: number;
  title?: string | null;
  media_type?: string | null;
  season?: number | null;
  episode?: number | null;
  offset_ms?: number | null;
  user?: string | null;
}

export interface RescueLeavingSoonConfirmation {
  title: string;
  year?: number | null;
  media_type?: "movie" | "show" | string;
  days_left?: number | null;
  poster?: string | null;
  media_server_id?: string | null;
  collection_id?: number | null;
}

export type ConfirmationKind =
  | "request_media"
  | "download_media"
  | "contact_owner"
  | "request_subtitles"
  | "fix_subtitle_timing"
  | "remove_from_watchlist"
  | "rescue_leaving_soon"
  | "admin_review_pulsarr_approval"
  | "admin_fix_stuck_download"
  | "admin_reply_escalation"
  | "admin_invite_plex_user"
  | "admin_revert_subtitle_timing";

export interface ConfirmationPayload {
  candidates?: MediaCandidate[];
  download?: DownloadConfirmation;
  subtitle?: SubtitleConfirmation;
  timing?: TimingConfirmation;
  remove?: RemoveWatchlistConfirmation;
  rescue?: RescueLeavingSoonConfirmation;
  quota_warning?: QuotaWarning | null;
  summary?: string;
  severity?: string;
  session_count?: number;
  active_stream?: {
    title?: string;
    player?: string;
    is_transcoding?: boolean;
  };
  approval?: AdminApprovalConfirmation;
  remediation?: AdminRemediateDownloadConfirmation;
  escalation?: AdminReplyEscalationConfirmation;
  invite?: AdminInviteUserConfirmation;
  revert?: AdminRevertTimingConfirmation;
}

export interface PersistedConfirmation {
  token: string;
  kind: ConfirmationKind;
  payload: ConfirmationPayload;
  state: "pending" | "resolved" | "cancelled";
  outcome?: string | null;
  live_status?: "running" | "idle" | "expired";
}

export type ChatWidget =
  | {
      kind: "media_status";
      title: string;
      year: number | null;
      media_type: "movie" | "show" | string;
      poster: string | null;
      on_server: boolean;
      in_library: boolean;
      plex_url: string | null;
      resolution: string | null;
      held_by_limit?: boolean;
      downloading?: {
        status: string;
        progress_percent: number;
        speed?: string | null;
        eta?: string | null;
        stuck?: boolean;
        stuck_reason?: StuckReason | string | null;
        stuck_explanation?: string | null;
        needs_owner?: boolean;
      } | null;
      seasons?: { season: number; episode_file_count?: number; episode_count?: number }[];
    }
  | {
      kind: "quota_watchlist";
      limited: boolean;
      media_type_limited?: "movie" | "show" | null;
      movie_quota?: QuotaMeter | null;
      show_quota?: QuotaMeter | null;
      items: {
        title: string;
        year?: number | null;
        media_type: "movie" | "show" | string;
        rating_key: string | null;
        status: string;
        thumb: string | null;
        on_server?: boolean;
        is_complete?: boolean;
        plex_url?: string | null;
        progress?: number | null;
        download_speed?: string | null;
        eta?: string | null;
        stuck_reason?: StuckReason | string | null;
        stuck_explanation?: string | null;
        needs_owner?: boolean;
      }[];
    }
  | {
      kind: "downloads";
      total_download_speed?: string | null;
      items: {
        title: string;
        progress_percent: number;
        speed?: string | null;
        eta?: string | null;
        state: string;
        stuck?: boolean;
        stuck_reason?: string | null;
        stuck_explanation?: string | null;
        needs_owner?: boolean;
      }[];
    }
  | {
      kind: "playback";
      title: string;
      player: string;
      state: string;
      is_transcoding: boolean;
      source_resolution?: string | null;
      stream_resolution?: string | null;
      transcode_speed?: number | null;
      reasons: string[];
      reason_codes?: PlaybackReasonCode[];
      severity: "ok" | "degraded" | "problem";
      guide_id?: string | null;
    }
  | {
      kind: "subtitles_status";
      title: string;
      year: number | null;
      media_type: "movie" | "show" | string;
      poster: string | null;
      requestable_count: number;
      available_count: number;
      in_progress_count: number;
      unavailable_count: number;
      seasons?: { season: number; downloaded?: number; with_greek?: number }[];
      summary_note?: string | null;
      summary_note_code?: string | null;
      summary_note_params?: Record<string, string | number | null | undefined> | null;
    }
  | {
      kind: "media_tracks";
      title: string;
      year?: number | null;
      media_type?: "movie" | "show" | string;
      season?: number | null;
      episode?: number | null;
      poster?: string | null;
      plex_url?: string | null;
      video?: MediaTrackVideo | null;
      audio?: MediaTrackStream[];
      subtitles?: MediaTrackStream[];
    }
  | {
      kind: "admin_sessions";
      title?: string;
      sessions: PlaybackSession[];
      server_load?: ServerLoad | null;
    }
  | {
      kind: "admin_health";
      title?: string;
      services?: Record<string, { configured: boolean; reachable: boolean; maintenance?: boolean }>;
      disks?: DiskMetric[];
      arr_health?: ArrHealthSummary;
      counts?: {
        open_escalations?: number;
        unresolved_escalations?: number;
        pending_approvals?: number;
        stuck_downloads?: number;
        needs_owner_downloads?: number;
      };
      degraded?: Record<string, string>;
    }
  | {
      kind: "admin_approvals";
      title?: string;
      configured?: boolean;
      items: AdminApprovalItem[];
    }
  | {
      kind: "whats_new";
      filter?: "recent" | "upcoming" | "both" | string;
      recently_added?: {
        title?: string | null;
        media_type?: "movie" | "show" | string | null;
        year?: number | null;
        added_at?: string | null;
      }[];
      upcoming?: {
        title?: string | null;
        episode_title?: string | null;
        season?: number | null;
        episode?: number | null;
        year?: number | null;
        media_type?: "movie" | "show" | string | null;
        release_date?: string | null;
        has_file?: boolean;
      }[];
      partial?: string | null;
      partial_sources?: ("plex" | "radarr_calendar" | "sonarr_calendar" | string)[];
    }
  | {
      kind: "playback_history";
      items: {
        title: string;
        media_type?: string | null;
        player?: string | null;
        is_transcoding?: boolean;
        transcode_decision?: string | null;
        video_decision?: string | null;
        audio_decision?: string | null;
        subtitle_decision?: string | null;
        percent_complete?: number | null;
        watched_at?: string | null;
      }[];
      checkup?: {
        kind: string;
        count?: number;
        device?: string | null;
        from_res?: string | null;
        to_res?: string | null;
        codec?: string | null;
        guide_id?: string | null;
      } | null;
      had_transcode?: boolean;
    }
  | {
      kind: "admin_escalations";
      title?: string;
      status_filter?: string | null;
      items: {
        id: number;
        user: string;
        summary: string;
        status: string;
        admin_reply?: string | null;
        replied_at?: string | null;
        created_at: string;
        conversation_id?: number | null;
      }[];
    }
  | {
      kind: "admin_quotas";
      title?: string;
      configured: boolean;
      users: {
        user_id?: number | null;
        username: string;
        role?: string | null;
        pulsarr_user_id?: string | null;
        can_request?: boolean;
        pending_held?: { movie?: number; show?: number } | null;
        quota?: {
          movie?: QuotaMeter | null;
          show?: QuotaMeter | null;
          any_exceeded?: boolean;
          movie_exceeded?: boolean;
          show_exceeded?: boolean;
          note?: string | null;
        } | null;
      }[];
    };

// ---------------------------------------------------------------------------
// Chat streaming
// ---------------------------------------------------------------------------

export type ChatEvent =
  | { type: "thinking" }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; status: "running" | "done" }
  | { type: "widget"; widget: ChatWidget }
  | { type: "options"; options: ChatOption[] }
  | {
      type: "confirmation";
      token: string;
      kind: ConfirmationKind;
      payload: ConfirmationPayload;
    }
  | { type: "done"; conversation_id: number }
  | { type: "error"; code: string };

/**
 * Stream one chat turn.
 *
 * EventSource cannot POST, so this reads the SSE body off fetch directly and
 * parses `data:` frames itself. Partial frames are held in a buffer because a
 * network chunk boundary can land anywhere, including mid-JSON.
 */
export interface StreamChatOptions {
  subtitleRequestId?: number | null;
  context?: Record<string, unknown> | null;
  imageBase64?: string | null;
  imageMimeType?: string | null;
}

export interface StreamChatParams extends StreamChatOptions {
  message: string;
  conversationId?: number | null;
  onEvent: (event: ChatEvent) => void;
  signal?: AbortSignal;
}

export async function streamChat(params: StreamChatParams): Promise<void>;
export async function streamChat(
  message: string,
  conversationId: number | null,
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
  options?: StreamChatOptions,
): Promise<void>;
export async function streamChat(
  messageOrParams: string | StreamChatParams,
  conversationIdArg: number | null = null,
  onEventArg?: (event: ChatEvent) => void,
  signalArg?: AbortSignal,
  optionsArg?: StreamChatOptions,
): Promise<void> {
  const params: StreamChatParams =
    typeof messageOrParams === "string"
      ? {
          message: messageOrParams,
          conversationId: conversationIdArg,
          onEvent: onEventArg!,
          signal: signalArg,
          ...(optionsArg ?? {}),
        }
      : messageOrParams;

  const {
    message,
    conversationId = null,
    onEvent,
    signal,
    subtitleRequestId,
    context,
    imageBase64,
    imageMimeType,
  } = params;

  const payload: Record<string, unknown> = {
    message,
    conversation_id: conversationId,
  };
  if (subtitleRequestId != null) {
    payload.subtitle_request_id = subtitleRequestId;
  }
  if (context != null) {
    payload.context = context;
  }
  if (imageBase64 && imageMimeType) {
    payload.image_base64 = imageBase64;
    payload.image_mime_type = imageMimeType;
  }
  if (signal?.aborted) return;

  const streamController = new AbortController();
  let abortedByCaller = false;
  let connectTimedOut = false;
  let idleTimedOut = false;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let sawDone = false;
  let connectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let idleTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let settlePendingRead: (() => void) | null = null;

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      globalThis.clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      globalThis.clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const cancelActiveReader = () => {
    if (activeReader) {
      void activeReader.cancel().catch(() => undefined);
    }
  };

  const isCallerAborted = () => abortedByCaller || Boolean(signal?.aborted);

  const onCallerAbort = () => {
    abortedByCaller = true;
    clearConnectTimer();
    clearIdleTimer();
    streamController.abort();
    cancelActiveReader();
    settlePendingRead?.();
  };

  if (signal) {
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    let response: Response;
    connectTimer = globalThis.setTimeout(() => {
      connectTimer = null;
      connectTimedOut = true;
      streamController.abort();
    }, payload.image_base64 ? CHAT_STREAM_IMAGE_CONNECT_TIMEOUT_MS : CHAT_STREAM_CONNECT_TIMEOUT_MS);

    try {
      response = await fetch(`${API_PREFIX}/chat/stream`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: streamController.signal,
      });
    } catch (error) {
      if (isCallerAborted()) return;
      if (connectTimedOut) {
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
      emitApiTransport({ type: "offline" });
      throw error;
    } finally {
      clearConnectTimer();
    }

    if (isCallerAborted()) {
      void response.body?.cancel?.().catch(() => undefined);
      return;
    }
    if (connectTimedOut) {
      void response.body?.cancel?.().catch(() => undefined);
      onEvent({ type: "error", code: "assistant_unreachable" });
      return;
    }

    if (!response.ok) {
      if (response.status === 401) {
        clearApiCache();
        emitApiTransport({ type: "unauthorized", status: 401, path: "/chat/stream" });
        if (!isCallerAborted()) onEvent({ type: "error", code: "unauthorized" });
        return;
      }
      let detail: unknown = null;
      let bodyError: unknown = null;
      try {
        const body = await response.json();
        detail = body?.detail ?? null;
        bodyError = body?.error ?? null;
      } catch {
        /* ignore */
      }
      if (isCallerAborted()) return;
      if (response.status === 503 && bodyError === "offline") {
        emitApiTransport({ type: "offline" });
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
      if (response.status === 429) {
        const retry = extractStreamRetryAfter(detail, response) ?? 0;
        onEvent({ type: "error", code: `rate_limited:${retry}` });
        return;
      }
      if (response.status === 503) {
        const retryAfter = extractStreamRetryAfter(detail, response);
        if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
          onEvent({ type: "error", code: `assistant_unavailable:${Math.ceil(retryAfter)}` });
          return;
        }
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
      if (response.status === 502 || response.status === 504) {
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
      onEvent({ type: "error", code: "assistant_error" });
      return;
    }

    emitApiTransport({ type: "online" });

    const reader = response.body?.getReader();
    if (!reader) {
      if (!isCallerAborted()) onEvent({ type: "error", code: "assistant_unreachable" });
      return;
    }
    activeReader = reader;

    if (isCallerAborted()) {
      cancelActiveReader();
      return;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let sawTerminalEvent = false;

    const processFrame = (frame: string) => {
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");

      if (data) {
        try {
          const parsed = JSON.parse(data) as ChatEvent;
          if (isCallerAborted()) return;
          if (parsed.type === "done" || parsed.type === "error") {
            sawTerminalEvent = true;
            if (parsed.type === "done") {
              sawDone = true;
              invalidateApiCache(["/chat/conversations"]);
              const doneConvId = parsed.conversation_id ?? conversationId;
              const threadTargets: string[] = [];
              if (doneConvId != null) {
                threadTargets.push(`/chat/conversations/${doneConvId}`);
              }
              if (conversationId != null && conversationId !== doneConvId) {
                threadTargets.push(`/chat/conversations/${conversationId}`);
              }
              invalidateApiCache(threadTargets);
            }
          }
          onEvent(parsed);
        } catch {
          /* skip malformed frame rather than killing the stream */
        }
      }
    };

    const readNextChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
      new Promise((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          settlePendingRead = null;
          clearIdleTimer();
          cb();
        };

        settlePendingRead = () => finish(() => resolve({ done: true, value: undefined }));

        idleTimer = globalThis.setTimeout(() => {
          idleTimer = null;
          finish(() => {
            idleTimedOut = true;
            streamController.abort();
            cancelActiveReader();
            resolve({ done: true, value: undefined });
          });
        }, CHAT_STREAM_IDLE_TIMEOUT_MS);

        reader.read().then(
          (result) => finish(() => resolve(result)),
          (err) => finish(() => reject(err)),
        );
      });

    try {
      while (true) {
        if (isCallerAborted()) {
          cancelActiveReader();
          return;
        }
        const { done, value } = await readNextChunk();
        if (isCallerAborted()) {
          cancelActiveReader();
          return;
        }
        if (idleTimedOut) {
          cancelActiveReader();
          onEvent({ type: "error", code: "assistant_unreachable" });
          return;
        }
        if (done) {
          buffer += decoder.decode().replace(/\r\n/g, "\n");
          break;
        }

        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

        // SSE frames are separated by a blank line.
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          if (isCallerAborted()) {
            cancelActiveReader();
            return;
          }
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          processFrame(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (isCallerAborted()) {
        cancelActiveReader();
        return;
      }
      if (idleTimedOut) {
        cancelActiveReader();
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
      throw error;
    } finally {
      clearIdleTimer();
      settlePendingRead = null;
      if (isCallerAborted() || idleTimedOut) {
        cancelActiveReader();
      }
    }

    if (buffer.trim()) {
      processFrame(buffer);
    }

    if (!sawTerminalEvent && !isCallerAborted()) {
      onEvent({ type: "error", code: "assistant_unreachable" });
    }
  } finally {
    clearConnectTimer();
    clearIdleTimer();
    settlePendingRead = null;
    signal?.removeEventListener("abort", onCallerAbort);
    // A stopped or failed reply can still have created or retitled a thread.
    if (!sawDone) {
      const targets = ["/chat/conversations"];
      if (conversationId != null) {
        targets.push(`/chat/conversations/${conversationId}`);
      }
      invalidateApiCache(targets);
    }
  }
}
