/** Typed client for the hub API. */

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

export type ArrServiceState = "healthy" | "warnings" | "unconfigured" | "error";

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

export type TelemetryState = "online" | "degraded" | "offline" | "unconfigured" | "error";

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
  discord_invite_url: string | null;
  discord_configured: boolean;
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

export interface UserRequestItem {
  id: string;
  audit_id?: number | null;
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
  status: "downloading" | "queued" | "completed" | "cancelled" | "stuck";
  progress: number;
  download_speed: string | null;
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
    rating_key?: string | null;
    status: string;
    thumb?: string | null;
  }[];
  watchlist_items?: {
    title: string;
    media_type: string;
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

export {
  ApiError,
  NetworkError,
  RequestAbortedError,
  isAbortError,
  MAX_CACHE_ENTRIES,
  peekApiCache,
  setApiCache,
  subscribeApiCache,
  invalidateApiCache,
  subscribeApiTransport,
  clearApiCache,
  type GetRequestOptions,
  type ApiTransportEvent,
} from "./api/core";
export { PIN_PENDING } from "./api/authLogin";

import * as adminApi from "./api/admin";
import * as authApi from "./api/auth";
import * as authLoginApi from "./api/authLogin";
import * as chatApi from "./api/chat";
import * as configApi from "./api/config";
import * as pushApi from "./api/push";
import * as requestsApi from "./api/requests";
import * as statusApi from "./api/status";
import * as subtitlesApi from "./api/subtitles";

export const api = {
  // --- app ----------------------------------------------------------------
  config: configApi.config,

  // --- auth ---------------------------------------------------------------
  startLogin: authLoginApi.startLogin,
  claimLogin: authLoginApi.claimLogin,
  me: authApi.me,
  setLocale: authApi.setLocale,
  logout: authApi.logout,

  // --- status -------------------------------------------------------------
  serverStatus: statusApi.serverStatus,
  myStatus: statusApi.myStatus,
  playbackCheckup: statusApi.playbackCheckup,
  myEscalations: statusApi.myEscalations,
  downloads: statusApi.downloads,
  integrations: statusApi.integrations,

  // --- chat ---------------------------------------------------------------
  conversations: chatApi.conversations,
  conversation: chatApi.conversation,
  deleteConversation: chatApi.deleteConversation,
  confirm: chatApi.confirm,
  cancelChatConfirmation: chatApi.cancelChatConfirmation,
  prepareEscalation: chatApi.prepareEscalation,

  // --- requests -----------------------------------------------------------
  myRequests: requestsApi.myRequests,
  removeWatchlistItem: requestsApi.removeWatchlistItem,
  leavingSoon: requestsApi.leavingSoon,
  rescueLeavingSoon: requestsApi.rescueLeavingSoon,
  searchMedia: requestsApi.searchMedia,
  createRequest: requestsApi.createRequest,
  autoSearch: requestsApi.autoSearch,
  cancelRequest: requestsApi.cancelRequest,

  // --- subtitles ----------------------------------------------------------
  mySubtitles: subtitlesApi.mySubtitles,
  recentSubtitles: subtitlesApi.recentSubtitles,
  unseenSubtitles: subtitlesApi.unseenSubtitles,
  searchSubtitleTitles: subtitlesApi.searchSubtitleTitles,
  lookupSubtitles: subtitlesApi.lookupSubtitles,
  requestSubtitles: subtitlesApi.requestSubtitles,
  cancelSubtitles: subtitlesApi.cancelSubtitles,
  escalateSubtitleRequest: subtitlesApi.escalateSubtitleRequest,

  // --- admin --------------------------------------------------------------
  adminOverview: adminApi.adminOverview,
  testIntegration: adminApi.testIntegration,
  resetIntegrationBreaker: adminApi.resetIntegrationBreaker,
  setIntegrationMaintenance: adminApi.setIntegrationMaintenance,
  adminSessions: adminApi.adminSessions,
  adminApprovals: adminApi.adminApprovals,
  approvePulsarrRequest: adminApi.approvePulsarrRequest,
  rejectPulsarrRequest: adminApi.rejectPulsarrRequest,
  adminQuotas: adminApi.adminQuotas,
  adminDownloads: adminApi.adminDownloads,
  remediateDownload: adminApi.remediateDownload,
  adminSharedMutations: adminApi.adminSharedMutations,
  revertSharedMutation: adminApi.revertSharedMutation,
  escalations: adminApi.escalations,
  updateEscalation: adminApi.updateEscalation,
  requestAudit: adminApi.requestAudit,
  adminUsers: adminApi.adminUsers,
  updateAdminUser: adminApi.updateAdminUser,
  plexLibraries: adminApi.plexLibraries,
  inviteUser: adminApi.inviteUser,

  // --- push notifications -------------------------------------------------
  pushKey: pushApi.pushKey,
  pushSubscribe: pushApi.pushSubscribe,
  pushUnsubscribe: pushApi.pushUnsubscribe,
  pushTest: pushApi.pushTest,
};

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
  approvals: AdminApprovalItem[];
  stats: Record<string, unknown>;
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
  users: AdminQuotaUser[];
  degraded?: Record<string, string>;
}

export interface DownloadRemediatePayload {
  action: "blocklist_and_research" | "resume_torrent" | "reannounce_torrent";
  queue_id?: number | null;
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
  context: { sessions?: PlaybackSession[]; server_load?: ServerLoad };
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
        plex_url?: string | null;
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

export { streamChat } from "./api/streamChat";
