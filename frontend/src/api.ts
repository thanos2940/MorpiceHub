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

export interface Diagnosis {
  decision: string;
  is_transcoding: boolean;
  hardware_accelerated: boolean;
  throttled: boolean;
  transcode_speed: number | null;
  severity: "ok" | "degraded" | "problem";
  reasons: string[];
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

export interface ArrHealthSummary {
  radarr: ArrHealthItem[];
  sonarr: ArrHealthItem[];
}

export interface ServerLoad {
  available: boolean;
  is_online?: boolean;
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
}

export interface AppConfig {
  app_name: string;
  owner_name: string;
  discord_invite_url: string | null;
  default_locale: string;
}

export interface GuideSummary {
  id: string;
  locale: string;
  title: string;
  summary: string;
  tags: string[];
  icon: string;
  order: number;
}

export interface Guide extends GuideSummary {
  body: string;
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
  created_at: string;
  plex_url?: string | null;
  stuck_reason?: StuckReason | null;
  stuck_message?: string | null;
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

export class ApiError extends Error {
  status: number;
  detail: unknown;

  constructor(status: number, detail: unknown) {
    super(typeof detail === "string" ? detail : `Request failed (${status})`);
    this.status = status;
    this.detail = detail;
  }
}

/**
 * The request never reached the server: offline, DNS failure, or timed out.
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

/** No API call should hang a spinner forever; the hub is on the LAN. */
const DEFAULT_TIMEOUT_MS = 15_000;

const BASE_PATH = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
const API_PREFIX = `${BASE_PATH}/api`;

async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...init,
      // Last so a caller's spread can never drop the timeout.
      signal: controller.signal,
    });
  } catch {
    throw new NetworkError();
  } finally {
    window.clearTimeout(timer);
  }

  if (!response.ok) {
    let detail: unknown = response.statusText;
    try {
      const body = await response.json();
      // The service worker answers a failed /api call with this shape rather
      // than letting fetch reject, so unwrap it back into a NetworkError.
      if (response.status === 503 && body?.error === "offline") {
        throw new NetworkError();
      }
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    throw new ApiError(response.status, detail);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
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
  const timer = window.setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}/auth/claim`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
    });
  } catch {
    throw new NetworkError();
  } finally {
    window.clearTimeout(timer);
  }

  if (response.status === 202) return PIN_PENDING;

  if (!response.ok) {
    let detail: unknown = response.statusText;
    try {
      const body = await response.json();
      if (response.status === 503 && body?.error === "offline") {
        throw new NetworkError();
      }
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    throw new ApiError(response.status, detail);
  }

  return (await response.json()) as User;
}

export const api = {
  // --- app ----------------------------------------------------------------
  config: () => request<AppConfig>("/config"),

  // --- auth ---------------------------------------------------------------
  startLogin: () => request<{ auth_url: string }>("/auth/pin", { method: "POST" }),
  claimLogin: claimLogin,
  me: () => request<User>("/auth/me"),
  setLocale: (locale: string) =>
    request<User>("/auth/me", { method: "PATCH", body: JSON.stringify({ locale }) }),
  logout: () => request<{ status: string }>("/auth/logout", { method: "POST" }),

  // --- status -------------------------------------------------------------
  serverStatus: () => request<ServerLoad>("/status"),
  myStatus: () =>
    request<{ available: boolean; sessions: PlaybackSession[] }>("/status/me"),
  playbackCheckup: () =>
    request<{ issue: PlaybackCheckupIssue | null }>("/status/playback-checkup"),
  myEscalations: () =>
    request<{ escalations: UserEscalation[] }>("/status/escalations/mine"),
  downloads: () => request<DownloadTelemetry>("/status/downloads"),
  integrations: () =>
    request<Record<string, { configured: boolean; reachable: boolean }>>(
      "/status/integrations",
    ),

  // --- guides -------------------------------------------------------------
  guides: (locale: string) =>
    request<{ guides: GuideSummary[] }>(`/guides?locale=${locale}`),
  guide: (id: string, locale: string) =>
    request<Guide>(`/guides/${id}?locale=${locale}`),

  // --- chat ---------------------------------------------------------------
  conversations: () =>
    request<{ conversations: { id: number; title: string; updated_at: string }[] }>(
      "/chat/conversations",
    ),
  conversation: (id: number) =>
    request<{
      id: number;
      title: string;
      messages: {
        role: string;
        content: string;
        tools: { name: string }[];
        widgets?: ChatWidget[];
        options?: ChatOption[];
        confirmations?: PersistedConfirmation[];
        created_at: string;
      }[];
    }>(`/chat/conversations/${id}`),
  deleteConversation: (id: number) =>
    request<{ status: string }>(`/chat/conversations/${id}`, { method: "DELETE" }),
  confirm: (token: string, ratingKey?: string) =>
    // offer_push: a subtitle request went through and this account has no device
    // set up for notifications yet.
    request<{ ok: boolean; message: string; offer_push?: boolean }>("/chat/confirm", {
      method: "POST",
      body: JSON.stringify({ token, rating_key: ratingKey ?? null }),
    }),
  cancelChatConfirmation: (token: string) =>
    request<{ ok: boolean; cancelled?: boolean; message: string }>("/chat/confirm/cancel", {
      method: "POST",
      body: JSON.stringify({ token }),
    }),
  prepareEscalation: (summary?: string, conversationId?: number | null) =>
    request<{
      token: string;
      kind: "contact_owner";
      payload: {
        summary?: string;
        severity?: string;
        session_count?: number;
        active_stream?: {
          title?: string;
          player?: string;
          is_transcoding?: boolean;
        };
      };
      conversation_id: number;
    }>("/chat/prepare-escalation", {
      method: "POST",
      body: JSON.stringify({ summary: summary ?? null, conversation_id: conversationId ?? null }),
    }),

  // --- requests -----------------------------------------------------------
  myRequests: () =>
    request<{ requests: UserRequestItem[]; quota?: UserQuotaSummary | null }>("/requests/me"),
  upcomingMedia: () => request<UpcomingMediaResponse>("/requests/upcoming"),
  removeWatchlistItem: (ratingKey: string, title?: string) =>
    request<{ ok: boolean; rating_key: string; quota?: UserQuotaSummary | null }>(
      "/requests/watchlist/remove",
      {
        method: "POST",
        body: JSON.stringify({ rating_key: ratingKey, title: title ?? null }),
      },
    ),
  leavingSoon: () =>
    request<{ configured: boolean; items: LeavingSoonItem[] }>("/requests/leaving-soon"),
  rescueLeavingSoon: (payload: {
    media_server_id: string;
    collection_id: number;
    title?: string | null;
  }) =>
    request<{ ok: boolean; media_server_id: string; collection_id: number }>(
      "/requests/leaving-soon/rescue",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  searchMedia: (query: string, media_type?: string) =>
    request<{ candidates: RequestSearchCandidate[] }>("/requests/search", {
      method: "POST",
      body: JSON.stringify({ query, media_type: media_type ?? null }),
    }),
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
      message?: string;
      request_id?: number;
      request?: UserRequestItem;
      arr_status?: AutoSearchResult | null;
      quota_exceeded?: boolean;
      limit_message?: string | null;
      quota?: UserQuotaSummary | null;
    }>("/requests/create", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  autoSearch: (payload: AutoSearchPayload) =>
    request<AutoSearchResult>("/requests/auto-search", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  cancelRequest: (requestId: string | number) =>
    request<{ ok: boolean; id?: string; status: string }>(`/requests/${requestId}/cancel`, {
      method: "POST",
    }),

  // --- subtitles ----------------------------------------------------------
  mySubtitles: () =>
    request<{
      configured: boolean;
      language: string;
      requests: SubtitleRequestItem[];
    }>("/subtitles/me"),
  recentSubtitles: () => request<{ items: SubtitleCandidate[] }>("/subtitles/recent"),
  /** Finished requests not yet looked at — the Subtitles tab badge. */
  unseenSubtitles: () => request<{ unseen: number }>("/subtitles/unseen"),
  searchSubtitleTitles: (query: string) =>
    request<{ candidates: SubtitleCandidate[] }>("/subtitles/search", {
      method: "POST",
      body: JSON.stringify({ query }),
    }),
  // Omnisub may probe the video files over the network before answering.
  lookupSubtitles: (target: SubtitleTarget) =>
    request<SubtitleLookup>(
      "/subtitles/lookup",
      { method: "POST", body: JSON.stringify(target) },
      60_000,
    ),
  // Syncs and probes the requested episodes before answering.
  requestSubtitles: (target: SubtitleTarget) =>
    request<{
      ok: boolean;
      duplicate: boolean;
      message: string;
      request: SubtitleRequestItem;
    }>("/subtitles/request", { method: "POST", body: JSON.stringify(target) }, 130_000),
  cancelSubtitles: (requestId: number) =>
    request<{
      ok: boolean;
      request: SubtitleRequestItem;
    }>(`/subtitles/${requestId}/cancel`, { method: "POST" }),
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
  adminOverview: () => request<AdminOverview>("/admin/overview"),
  adminSessions: () => request<AdminSessionsResponse>("/admin/sessions"),
  adminApprovals: () => request<AdminApprovalsResponse>("/admin/approvals"),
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
  adminQuotas: () => request<AdminQuotasResponse>("/admin/quotas"),
  adminDownloads: () => request<DownloadTelemetry>("/admin/downloads"),
  remediateDownload: (payload: DownloadRemediatePayload) =>
    request<DownloadRemediateResponse>("/admin/downloads/remediate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  adminSharedMutations: () =>
    request<{ mutations: SharedMutationItem[] }>("/admin/shared-mutations"),
  revertSharedMutation: (auditId: number) =>
    request<RevertSharedMutationResponse>(`/admin/shared-mutations/${auditId}/revert`, {
      method: "POST",
    }),
  escalations: () => request<{ escalations: AdminEscalation[] }>("/admin/escalations"),
  updateEscalation: (id: number, status: string, reply?: string | null) =>
    request<{ status: string; admin_reply?: string | null; replied_at?: string | null }>(
      `/admin/escalations/${id}`,
      {
        method: "PATCH",
        body: JSON.stringify(reply?.trim() ? { status, reply: reply.trim() } : { status }),
      },
    ),
  requestAudit: () => request<{ requests: AdminRequest[] }>("/admin/requests"),
  adminUsers: () => request<{ users: AdminUser[] }>("/admin/users"),
  updateAdminUser: (userId: number, payload: { can_request: boolean }) =>
    request<{ ok: boolean; user: AdminUser }>(`/admin/users/${userId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  plexLibraries: () =>
    request<{ libraries: PlexLibrarySection[]; email_configured: boolean }>(
      "/admin/plex/libraries",
    ),
  inviteUser: (payload: InviteUserPayload) =>
    request<InviteUserResponse>("/admin/users/invite", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // --- push notifications -------------------------------------------------
  pushKey: () => request<{ public_key: string }>("/push/key"),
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
  pushTest: () => request<{ delivered: number }>("/push/test", { method: "POST" }),
};

export interface RecentPlexItem {
  rating_key: string;
  title: string;
  media_type: string;
  type?: string;
  year?: number | null;
  added_at?: string | number | null;
  thumb?: string | null;
  poster?: string | null;
  summary?: string | null;
  plex_url?: string | null;
  show_title?: string | null;
  season?: number | null;
  episode?: number | null;
  episode_title?: string | null;
}

export interface UpcomingReleaseItem {
  title: string;
  year?: number | null;
  media_type: "movie" | "show" | string;
  tmdb_id?: number | null;
  tvdb_id?: number | null;
  episode_title?: string | null;
  season?: number | null;
  episode?: number | null;
  poster?: string | null;
  release_date?: string | null;
  has_file: boolean;
  monitored: boolean;
}

export interface UpcomingMediaResponse {
  recently_added: RecentPlexItem[];
  upcoming: UpcomingReleaseItem[];
  movies_upcoming: UpcomingReleaseItem[];
  shows_upcoming: UpcomingReleaseItem[];
}

export interface AdminOverview {
  open_escalations: number;
  unresolved_escalations: number;
  pending_approvals: number;
  stuck_downloads: number;
  active_streams: number;
  services: Record<string, { configured: boolean; reachable: boolean }>;
  disks: DiskMetric[];
  arr_health: ArrHealthSummary;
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
      services?: Record<string, { configured: boolean; reachable: boolean }>;
      disks?: DiskMetric[];
      arr_health?: ArrHealthSummary;
      counts?: {
        open_escalations?: number;
        unresolved_escalations?: number;
        pending_approvals?: number;
        stuck_downloads?: number;
        needs_owner_downloads?: number;
      };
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
  const response = await fetch(`${API_PREFIX}/chat/stream`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    if (response.status === 401) {
      onEvent({ type: "error", code: "unauthorized" });
      return;
    }
    let detail: unknown = null;
    try {
      detail = (await response.json()).detail;
    } catch {
      /* ignore */
    }
    if (response.status === 429) {
      const retry =
        detail && typeof detail === "object" && "retry_after" in detail
          ? (detail as { retry_after: number }).retry_after
          : 0;
      onEvent({ type: "error", code: `rate_limited:${retry}` });
      return;
    }
    if (response.status === 503 && detail && typeof detail === "object" && "error" in detail) {
      if ((detail as { error?: string }).error === "offline") {
        onEvent({ type: "error", code: "assistant_unreachable" });
        return;
      }
    }
    onEvent({ type: "error", code: "assistant_error" });
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    onEvent({ type: "error", code: "assistant_error" });
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

    // SSE frames are separated by a blank line.
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);

      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");

      if (data) {
        try {
          onEvent(JSON.parse(data) as ChatEvent);
        } catch {
          /* skip malformed frame rather than killing the stream */
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
}
