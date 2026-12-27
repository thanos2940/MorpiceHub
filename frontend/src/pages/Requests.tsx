import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { useAuth } from "../auth";
import { useOfflineActionGuard } from "../hooks/useOfflineActionGuard";
import { usePolling } from "../hooks/usePolling";
import { useSnapshotSavedAt } from "../hooks/useSnapshotSavedAt";
import { useUndoableDelete } from "../hooks/useUndoableDelete";
import { useAppConfig } from "../appConfig";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isIdleDownloadSpeed,
  isIdleDownloadState,
  resolveDownloadPresentation,
} from "../utils/media";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";
import { haptic } from "../utils/haptics";

import {
  api,
  ApiError,
  isAbortError,
  NetworkError,
  peekApiCache,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  searchMediaCacheKey,
  subscribeApiCache,
  subscribeApiTransport,
  type GetRequestOptions,
  type LeavingSoonItem,
  type RequestSearchCandidate,
  type ServiceHealthMeta,
  type SubtitleRequestItem,
  type UserQuotaSummary,
  type UserRequestItem,
} from "../api";
import { readOfflineApiSnapshot } from "../utils/offlineStore";
import {
  AlertIcon,
  BookmarkIcon,
  ChatIcon,
  CheckIcon,
  ChevronRight,
  ClockIcon,
  SendIcon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RefreshIcon,
  SearchIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  XIcon,
} from "../components/Icons";
import {
  ChunkErrorBoundary,
  LazySheetSlot,
  retryableLazy as lazy,
} from "../components/ChunkErrorBoundary";
import {
  DebouncedSearchInput,
  type DebouncedSearchInputHandle,
} from "../components/DebouncedSearchInput";
import { EmptyState } from "../components/EmptyState";
import {
  ServiceStatusNotice,
  resolveEmptyStatePrecedence,
  resolveStatusBanner,
} from "../components/ServiceStatusNotice";
import {
  excludeMaintenanceFromDegraded,
  formatDegradedServices,
  formatServiceNames,
} from "../utils/statusMappers";
import { useReportIssue } from "../components/Layout";
import { AnimatedProgress } from "../components/Motion";
import { BarButton, NavBar } from "../components/NavBar";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { Poster } from "../components/Poster";
import { PullToRefresh } from "../components/PullToRefresh";
import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import { FilterStripSkeleton } from "../components/FilterStripSkeleton";
import {
  LeavingSoonCardSkeleton,
  RequestCardSkeleton,
  SearchRowsSkeleton,
} from "../components/MediaSkeletons";
import {
  MobileAlertStripSkeleton,
  type MobileAlertStripSkeletonVariant,
} from "./requests/MobileAlertStripSkeleton";
import { StuckBanner, StuckReasonBlock } from "../components/StuckNotice";
import type { ToastDiagnostic } from "../components/Toast";
import { SnapshotFreshnessNotice } from "../components/SnapshotFreshnessNotice";
import { useToast } from "../components/ToastProvider";

const NotifyPrompt = lazy(() =>
  import("../components/Notifications").then((m) => ({ default: m.NotifyPrompt })),
);
const ConfirmSheet = lazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.ConfirmSheet })),
);
const Sheet = lazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.Sheet })),
);

// Lazy-load secondary sub-views (Discover search, Leaving Soon tab, and Quota/Mobile
// alert banners) so default /requests renders without downloading inactive tab or
// search picker code.
const LazyDiscoverSearchSection = lazy(() => import("./requests/DiscoverSearchSection"));
const LazyLeavingSoonTab = lazy(() => import("./requests/LeavingSoonTab"));
const LazyQuotaAlerts = lazy(() => import("./requests/QuotaAlerts"));

function prefetchDiscoverSearch() {
  void import("./requests/DiscoverSearchSection").catch(() => {
    /* Chunk load failures are surfaced by ChunkErrorBoundary with a retry control. */
  });
}
function prefetchLeavingSoonTab() {
  void import("./requests/LeavingSoonTab").catch(() => {
    /* Chunk load failures are surfaced by ChunkErrorBoundary with a retry control. */
  });
}
function prefetchQuotaAlerts() {
  void import("./requests/QuotaAlerts").catch(() => {
    /* Chunk load failures are surfaced by ChunkErrorBoundary with a retry control. */
  });
}

const POLL_INTERVAL = 10_000;
const IDLE_POLL_INTERVAL = 45_000;
const IDLE_FULL_RECONCILE_MS = 5 * 60_000;
const KICKSTART_COOLDOWN_MS = 20_000;
const POST_KICKSTART_FAST_POLL_MS = 30_000;
const REQUESTS_PAGE_SIZE = 50;
const REQUESTS_API_MAX_LIMIT = 200;
const REQUESTS_WINDOW_CONCURRENCY = 3;

const LIVE_HEALTH_SERVICES = new Set(["downloads", "qbittorrent", "radarr", "sonarr"]);

interface MergedWindowCacheEntry {
  pages: MyRequestsPageResponse[];
  merged: MyRequestsPageResponse;
}

const mergedRequestsWindowCache = new WeakMap<
  MyRequestsPageResponse,
  MergedWindowCacheEntry[]
>();

export interface MyRequestsPageResponse extends ServiceHealthMeta {
  requests: UserRequestItem[];
  quota?: UserQuotaSummary | null;
  has_more?: boolean;
  scope?: "full" | "live";
}

function normalizeMediaKind(mediaType: string | null | undefined): string {
  const lower = (mediaType ?? "").trim().toLowerCase();
  if (lower === "series" || lower === "tv" || lower === "show") return "show";
  if (lower === "movie" || lower === "film") return "movie";
  return lower;
}

function requestIdentityKeys(item: UserRequestItem): string[] {
  const keys: string[] = [];
  const kind = normalizeMediaKind(item.media_type);
  const normTitle = normalizeTitleKey(item.title);
  if (normTitle) {
    keys.push(`title:${kind}:${normTitle}`);
  }
  if (item.tmdb_id != null) {
    keys.push(`tmdb:${kind}:${item.tmdb_id}`);
  }
  if (item.tvdb_id != null) {
    keys.push(`tvdb:${kind}:${item.tvdb_id}`);
  }
  return keys;
}

function isMovingRequestStatus(status: UserRequestItem["status"]): boolean {
  return status === "downloading" || status === "importing" || status === "stuck";
}

export function isDownloadsTelemetryDegraded(
  degraded?: Record<string, string> | null,
  maintenance?: string[] | null,
): boolean {
  if (
    degraded &&
    (degraded.downloads || degraded.qbittorrent || degraded.radarr || degraded.sonarr)
  ) {
    return true;
  }
  if (!maintenance || maintenance.length === 0) return false;
  return maintenance.some((svc) => {
    const normalized = String(svc).trim().toLowerCase();
    return (
      normalized === "downloads" ||
      normalized === "qbittorrent" ||
      normalized === "radarr" ||
      normalized === "sonarr"
    );
  });
}

export function mergeLiveServiceHealth(
  prevDegraded: Record<string, string>,
  prevMaintenance: string[],
  liveDegraded?: Record<string, string> | null,
  liveMaintenance?: string[] | null,
): { degraded: Record<string, string>; maintenance: string[] } {
  const nextDegraded: Record<string, string> = {};
  for (const [key, value] of Object.entries(prevDegraded)) {
    if (!LIVE_HEALTH_SERVICES.has(key.trim().toLowerCase())) {
      nextDegraded[key] = value;
    }
  }
  if (liveDegraded) {
    for (const [key, value] of Object.entries(liveDegraded)) {
      nextDegraded[key] = value;
    }
  }

  const preservedMaintenance = prevMaintenance.filter(
    (svc) => !LIVE_HEALTH_SERVICES.has(String(svc).trim().toLowerCase()),
  );
  const nextMaintenance = Array.from(
    new Set([...preservedMaintenance, ...(liveMaintenance ?? [])]),
  );

  return { degraded: nextDegraded, maintenance: nextMaintenance };
}

export interface MergeLiveRequestsResult {
  items: UserRequestItem[];
  needsFullReconcile: boolean;
}

function isTerminalRequestStatus(status: UserRequestItem["status"]): boolean {
  return status === "completed" || status === "cancelled";
}

function applyLiveTelemetryToItem(
  existing: UserRequestItem,
  live: UserRequestItem,
): UserRequestItem {
  const nextStatus = live.status;
  const nextProgress = live.progress;
  const nextSpeed = live.download_speed ?? null;
  const nextEta = live.eta ?? null;
  const nextStuckReason = live.stuck_reason ?? null;
  const nextStuckMessage = live.stuck_message ?? null;
  const nextStuckFor = live.stuck_for_seconds ?? null;
  const nextStuckDetail = live.stuck_detail ?? null;
  const nextNeedsOwner = live.needs_owner ?? false;
  const nextHeldReason = isMovingRequestStatus(nextStatus)
    ? null
    : (existing.held_reason ?? live.held_reason ?? null);

  if (
    existing.status === nextStatus &&
    existing.progress === nextProgress &&
    (existing.download_speed ?? null) === nextSpeed &&
    (existing.eta ?? null) === nextEta &&
    (existing.stuck_reason ?? null) === nextStuckReason &&
    (existing.stuck_message ?? null) === nextStuckMessage &&
    (existing.stuck_for_seconds ?? null) === nextStuckFor &&
    (existing.stuck_detail ?? null) === nextStuckDetail &&
    Boolean(existing.needs_owner) === Boolean(nextNeedsOwner) &&
    (existing.held_reason ?? null) === nextHeldReason
  ) {
    return existing;
  }

  return {
    ...existing,
    audit_id: existing.audit_id ?? live.audit_id,
    rating_key: existing.rating_key ?? live.rating_key,
    year: existing.year ?? live.year,
    poster: existing.poster ?? live.poster,
    thumb: existing.thumb ?? live.thumb,
    tmdb_id: existing.tmdb_id ?? live.tmdb_id,
    tvdb_id: existing.tvdb_id ?? live.tvdb_id,
    has_file: existing.has_file || live.has_file,
    in_library: existing.in_library || live.in_library,
    monitored: live.monitored ?? existing.monitored,
    held_reason: nextHeldReason,
    plex_url: existing.plex_url ?? live.plex_url,
    status: nextStatus,
    progress: nextProgress,
    download_speed: nextSpeed,
    eta: nextEta,
    stuck_reason: nextStuckReason,
    stuck_message: nextStuckMessage,
    stuck_for_seconds: nextStuckFor,
    stuck_detail: nextStuckDetail,
    needs_owner: nextNeedsOwner,
  };
}

/**
 * Merge a lightweight `scope=live` polling payload into existing Requests state.
 *
 * - Active items matching an existing card (by `id` or normalized media identity)
 *   update progress, speed, ETA, and stuck telemetry in place while preserving
 *   static catalog metadata (posters, `plex_url`, watchlist/history order).
 * - Flags `needsFullReconcile` when:
 *   1. A previously moving item (`downloading`, `importing`, `stuck`) disappears
 *      from the live payload (while download telemetry is healthy),
 *   2. A previously moving item transitions to a terminal state, or
 *   3. A new untracked live item appears that is not yet in `existingRequests`.
 */
export function mergeLiveRequests(
  existingRequests: UserRequestItem[],
  liveRequests: UserRequestItem[],
  options?: { downloadsDegraded?: boolean },
): MergeLiveRequestsResult {
  const downloadsDegraded = Boolean(options?.downloadsDegraded);
  const liveById = new Map<string, UserRequestItem>();
  const liveByIdentity = new Map<string, UserRequestItem>();
  for (const item of liveRequests) {
    if (!liveById.has(item.id)) {
      liveById.set(item.id, item);
    }
    for (const key of requestIdentityKeys(item)) {
      if (!liveByIdentity.has(key)) {
        liveByIdentity.set(key, item);
      }
    }
  }

  const matchedLive = new Set<UserRequestItem>();
  let changed = false;
  let needsFullReconcile = false;

  const updatedExisting = existingRequests.map((existing) => {
    let matched = liveById.get(existing.id);
    if (!matched) {
      for (const key of requestIdentityKeys(existing)) {
        const byIdentity = liveByIdentity.get(key);
        if (byIdentity) {
          matched = byIdentity;
          break;
        }
      }
    }

    if (matched) {
      matchedLive.add(matched);
      if (isMovingRequestStatus(existing.status) && isTerminalRequestStatus(matched.status)) {
        needsFullReconcile = true;
      }
      const next = applyLiveTelemetryToItem(existing, matched);
      if (next !== existing) {
        changed = true;
      }
      return next;
    }

    if (!downloadsDegraded && isMovingRequestStatus(existing.status)) {
      needsFullReconcile = true;
    }
    return existing;
  });

  const untrackedNew: UserRequestItem[] = [];
  for (const live of liveRequests) {
    if (!matchedLive.has(live)) {
      untrackedNew.push(live);
    }
  }

  if (untrackedNew.length > 0) {
    changed = true;
    needsFullReconcile = true;
  }

  return {
    items: changed ? [...untrackedNew, ...updatedExisting] : existingRequests,
    needsFullReconcile,
  };
}

export interface ReconcileRetainedOlderResult {
  items: UserRequestItem[];
  hasDepartedMoving: boolean;
}

/**
 * Reconcile retained older request pages against a fresh page-1 payload.
 *
 * - Any older item matched in `firstPage` (by id or normalized media identity)
 *   is updated in place with the latest live telemetry from `firstPage`.
 * - Any older item that was previously moving (`downloading`, `importing`, or
 *   `stuck`) and disappeared from `firstPage` (when download telemetry is not
 *   degraded or in maintenance) is transitioned to `queued` with transient
 *   fields cleared (without fabricating `completed`, `has_file`, or
 *   `in_library`) and flagged via `hasDepartedMoving` so the caller can fetch
 *   authoritative server status for loaded older pages.
 */
export function reconcileRetainedOlderRequests(
  retainedOlder: UserRequestItem[],
  firstPage: UserRequestItem[],
  options?: { downloadsDegraded?: boolean },
): ReconcileRetainedOlderResult {
  if (retainedOlder.length === 0) {
    return { items: retainedOlder, hasDepartedMoving: false };
  }

  const firstById = new Map<string, UserRequestItem>();
  const firstByIdentity = new Map<string, UserRequestItem>();
  for (const item of firstPage) {
    if (!firstById.has(item.id)) {
      firstById.set(item.id, item);
    }
    for (const key of requestIdentityKeys(item)) {
      if (!firstByIdentity.has(key)) {
        firstByIdentity.set(key, item);
      }
    }
  }

  const downloadsDegraded = Boolean(options?.downloadsDegraded);
  let changed = false;
  let hasDepartedMoving = false;

  const next = retainedOlder.map((older) => {
    let matched = firstById.get(older.id);
    if (!matched) {
      for (const key of requestIdentityKeys(older)) {
        const byIdentity = firstByIdentity.get(key);
        if (byIdentity) {
          matched = byIdentity;
          break;
        }
      }
    }
    if (matched) {
      if (matched !== older) {
        changed = true;
      }
      return matched;
    }

    if (!downloadsDegraded && isMovingRequestStatus(older.status)) {
      changed = true;
      hasDepartedMoving = true;
      return {
        ...older,
        status: "queued" as const,
        progress: 0,
        download_speed: null,
        eta: null,
        stuck_reason: null,
        stuck_message: null,
        stuck_for_seconds: null,
        stuck_detail: null,
        needs_owner: false,
      };
    }

    return older;
  });

  return {
    items: changed ? next : retainedOlder,
    hasDepartedMoving,
  };
}

export function mergeRequestPages(
  firstPage: UserRequestItem[],
  olderItems: UserRequestItem[],
): UserRequestItem[] {
  if (olderItems.length === 0) return firstPage;
  const seenIds = new Set<string>();
  const seenIdentities = new Set<string>();
  const merged: UserRequestItem[] = [];
  const append = (list: UserRequestItem[]) => {
    for (const item of list) {
      if (seenIds.has(item.id)) continue;
      const identityKeys = requestIdentityKeys(item);
      if (identityKeys.some((k) => seenIdentities.has(k))) continue;
      seenIds.add(item.id);
      for (const k of identityKeys) {
        seenIdentities.add(k);
      }
      merged.push(item);
    }
  };
  append(firstPage);
  append(olderItems);
  return merged;
}

export interface ResolvedRequestMutationError {
  message: string;
  diagnostic?: ToastDiagnostic;
}

export function resolveRequestMutationError(
  err: unknown,
  t: TFunction,
  fallback: string,
): ResolvedRequestMutationError {
  if (err instanceof ApiError) {
    const errorCode = err.errorCode?.trim() || undefined;
    if (errorCode) {
      return {
        message: resolveApiErrorCodeMessage(
          errorCode,
          err.retryAfterSeconds,
          t,
          "requests.errors",
          fallback,
        ),
        diagnostic: { code: errorCode },
      };
    }
    return {
      message: fallback,
      diagnostic: { code: err.status },
    };
  }
  if (err instanceof RequestTimeoutError) {
    const timeoutMessage = t("common.requestTimeout");
    return {
      message: timeoutMessage,
      diagnostic: { detail: timeoutMessage },
    };
  }
  if (err instanceof NetworkError) {
    const offline = t("common.offline");
    return {
      message: offline,
      diagnostic: { detail: offline },
    };
  }
  return {
    message: fallback,
    diagnostic: undefined,
  };
}

export async function fetchOlderRequestsPage(
  currentOffset: number,
  fetchPage: (
    opts?: {
      limit?: number;
      offset?: number;
    },
  ) => Promise<MyRequestsPageResponse>,
): Promise<MyRequestsPageResponse> {
  return fetchPage({
    limit: REQUESTS_PAGE_SIZE,
    offset: Math.max(REQUESTS_PAGE_SIZE, currentOffset),
  });
}

export async function fetchOlderRequestsWindow(
  loadedLimit: number,
  options: { force?: boolean; signal?: AbortSignal } | undefined,
  fetchPage: (
    opts?: {
      force?: boolean;
      signal?: AbortSignal;
      limit?: number;
      offset?: number;
    },
  ) => Promise<MyRequestsPageResponse>,
): Promise<MyRequestsPageResponse> {
  if (loadedLimit <= REQUESTS_PAGE_SIZE) {
    return {
      requests: [],
      quota: null,
      has_more: false,
      degraded: {},
      maintenance: [],
    };
  }

  const force = options?.force === true;
  const signal = options?.signal;
  const chunks: Array<{ offset: number; limit: number }> = [];
  for (
    let offset = REQUESTS_PAGE_SIZE;
    offset < loadedLimit;
    offset += REQUESTS_API_MAX_LIMIT
  ) {
    chunks.push({
      offset,
      limit: Math.min(REQUESTS_API_MAX_LIMIT, loadedLimit - offset),
    });
  }

  let mergedRequests: UserRequestItem[] = [];
  let degraded: Record<string, string> = {};
  const maintenanceSet = new Set<string>();
  let hasMore = false;
  let stoppedEarly = false;

  for (
    let batchStart = 0;
    batchStart < chunks.length && !stoppedEarly;
    batchStart += REQUESTS_WINDOW_CONCURRENCY
  ) {
    if (signal?.aborted) break;
    const batch = chunks.slice(batchStart, batchStart + REQUESTS_WINDOW_CONCURRENCY);
    const pages = await Promise.all(
      batch.map((chunk) =>
        fetchPage({
          limit: chunk.limit,
          offset: chunk.offset,
          ...(force ? { force: true } : {}),
          ...(signal ? { signal } : {}),
        }),
      ),
    );
    if (signal?.aborted) break;

    for (const page of pages) {
      mergedRequests =
        mergedRequests.length === 0
          ? page.requests
          : mergeRequestPages(mergedRequests, page.requests);
      if (page.degraded) {
        degraded = { ...degraded, ...page.degraded };
      }
      if (page.maintenance) {
        for (const svc of page.maintenance) {
          maintenanceSet.add(svc);
        }
      }
      hasMore = Boolean(page.has_more);
      if (!hasMore || page.requests.length === 0) {
        stoppedEarly = true;
        break;
      }
    }
  }

  return {
    requests: mergedRequests,
    quota: null,
    has_more: hasMore,
    degraded,
    maintenance: Array.from(maintenanceSet),
  };
}

export async function fetchRequestsWindow(
  targetLimit: number,
  options:
    | { force?: boolean; signal?: AbortSignal; revalidate?: GetRequestOptions["revalidate"] }
    | undefined,
  fetchPage: (
    opts?: {
      force?: boolean;
      signal?: AbortSignal;
      revalidate?: GetRequestOptions["revalidate"];
      limit?: number;
      offset?: number;
    },
  ) => Promise<MyRequestsPageResponse>,
): Promise<MyRequestsPageResponse> {
  const force = options?.force === true;
  const signal = options?.signal;
  const revalidate = options?.revalidate;
  const effectiveTarget = Math.max(REQUESTS_PAGE_SIZE, targetLimit);

  if (effectiveTarget <= REQUESTS_PAGE_SIZE) {
    return fetchPage(
      force || signal || revalidate
        ? {
            ...(force ? { force: true } : {}),
            ...(signal ? { signal } : {}),
            ...(revalidate ? { revalidate } : {}),
          }
        : undefined,
    );
  }

  if (effectiveTarget <= REQUESTS_API_MAX_LIMIT) {
    return fetchPage({
      limit: effectiveTarget,
      offset: 0,
      ...(force ? { force: true } : {}),
      ...(signal ? { signal } : {}),
      ...(revalidate ? { revalidate } : {}),
    });
  }

  const chunks: Array<{ offset: number; limit: number }> = [];
  for (let offset = 0; offset < effectiveTarget; offset += REQUESTS_API_MAX_LIMIT) {
    chunks.push({
      offset,
      limit: Math.min(REQUESTS_API_MAX_LIMIT, effectiveTarget - offset),
    });
  }

  let mergedRequests: UserRequestItem[] = [];
  let quota: UserQuotaSummary | null | undefined;
  let degraded: Record<string, string> = {};
  const maintenanceSet = new Set<string>();
  let hasMore = false;
  const constituentPages: MyRequestsPageResponse[] = [];
  let stoppedEarly = false;

  for (
    let batchStart = 0;
    batchStart < chunks.length && !stoppedEarly;
    batchStart += REQUESTS_WINDOW_CONCURRENCY
  ) {
    if (signal?.aborted) break;
    const batch = chunks.slice(batchStart, batchStart + REQUESTS_WINDOW_CONCURRENCY);
    const pages = await Promise.all(
      batch.map((chunk) =>
        fetchPage({
          limit: chunk.limit,
          offset: chunk.offset,
          ...(force ? { force: true } : {}),
          ...(signal ? { signal } : {}),
          ...(revalidate ? { revalidate } : {}),
        }),
      ),
    );
    if (signal?.aborted) break;

    for (let i = 0; i < pages.length; i++) {
      const chunk = batch[i];
      const page = pages[i];
      constituentPages.push(page);
      if (chunk.offset === 0) {
        mergedRequests = page.requests;
        quota = page.quota;
      } else {
        mergedRequests = mergeRequestPages(mergedRequests, page.requests);
      }
      if (page.degraded) {
        degraded = { ...degraded, ...page.degraded };
      }
      if (page.maintenance) {
        for (const svc of page.maintenance) {
          maintenanceSet.add(svc);
        }
      }
      hasMore = Boolean(page.has_more);
      if (!hasMore || page.requests.length === 0) {
        stoppedEarly = true;
        break;
      }
    }
  }

  if (constituentPages.length > 0) {
    const firstPage = constituentPages[0];
    const cachedEntries = mergedRequestsWindowCache.get(firstPage);
    if (cachedEntries) {
      const match = cachedEntries.find(
        (entry) =>
          entry.pages.length === constituentPages.length &&
          entry.pages.every((page, idx) => page === constituentPages[idx]),
      );
      if (match) {
        return match.merged;
      }
    }
    const merged: MyRequestsPageResponse = {
      requests: mergedRequests,
      quota: quota ?? null,
      has_more: hasMore,
      degraded,
      maintenance: Array.from(maintenanceSet),
    };
    const nextEntry: MergedWindowCacheEntry = { pages: constituentPages, merged };
    if (cachedEntries) {
      cachedEntries.push(nextEntry);
    } else {
      mergedRequestsWindowCache.set(firstPage, [nextEntry]);
    }
    return merged;
  }

  return {
    requests: mergedRequests,
    quota: quota ?? null,
    has_more: hasMore,
    degraded,
    maintenance: Array.from(maintenanceSet),
  };
}

type TabKey = "all" | "downloading" | "queued" | "watchlist" | "completed" | "stuck" | "leaving";
type MediaTypeFilter = "all" | "movie" | "show";
type CardSubtitleState = "available" | "in_progress";

export type RequestItemWithKey = UserRequestItem & { rating_key?: string | null };

const ACTIVE_SUB_STATES = new Set([
  "in_progress",
  "queued",
  "extracting",
  "translating",
  "paused",
]);

const DONE_SUB_STATES = new Set(["available", "completed", "complete"]);

export type SubtitleIndex = Map<string, SubtitleRequestItem[]>;
export type DiscoverRequestStatus = Exclude<UserRequestItem["status"], "cancelled"> | "held";
export interface DiscoverStatusIndex {
  byRatingKey: Map<string, DiscoverRequestStatus>;
  byKindTitle: Map<
    string,
    Array<{ year: number | null; status: DiscoverRequestStatus; ratingKey: string | null }>
  >;
}
export type RequestedSessionOutcome =
  | "watchlist_submitted"
  | "quota_exceeded"
  | "already_available";
export interface RequestedSessionEntry {
  title: string;
  media_type: string;
  year: number | null;
  outcome?: RequestedSessionOutcome;
}

const DISCOVER_STATUS_PRIORITY: Record<DiscoverRequestStatus, number> = {
  stuck: 6,
  importing: 5,
  downloading: 4,
  held: 3,
  queued: 2,
  completed: 1,
};

const VALID_DISCOVER_STATUSES: ReadonlySet<string> = new Set<DiscoverRequestStatus>([
  "completed",
  "downloading",
  "importing",
  "queued",
  "stuck",
  "held",
]);

export interface DiscoverStatusBadgeConfig {
  toneClass: string;
  labelKey: `requests.status.${DiscoverRequestStatus}`;
  icon: "check" | "clock" | "alert";
}

export const DISCOVER_STATUS_BADGE: Record<DiscoverRequestStatus, DiscoverStatusBadgeConfig> = {
  completed: {
    toneClass: "bg-positive/[0.14] text-positive",
    labelKey: "requests.status.completed",
    icon: "check",
  },
  downloading: {
    toneClass: "bg-accent/[0.15] text-accent-text",
    labelKey: "requests.status.downloading",
    icon: "clock",
  },
  importing: {
    toneClass: "bg-info/[0.14] text-info",
    labelKey: "requests.status.importing",
    icon: "clock",
  },
  held: {
    toneClass: "bg-warning/[0.14] text-warning",
    labelKey: "requests.status.held",
    icon: "clock",
  },
  queued: {
    toneClass: "bg-fill-2 text-label-2",
    labelKey: "requests.status.queued",
    icon: "clock",
  },
  stuck: {
    toneClass: "bg-warning/[0.14] text-warning",
    labelKey: "requests.status.stuck",
    icon: "alert",
  },
};

function pickHigherDiscoverStatus(
  current: DiscoverRequestStatus | null,
  next: DiscoverRequestStatus,
): DiscoverRequestStatus {
  if (!current) return next;
  return DISCOVER_STATUS_PRIORITY[next] > DISCOVER_STATUS_PRIORITY[current] ? next : current;
}

const requestDateFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatRequestDate(iso: string, lang: "el" | "en"): string {
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = requestDateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    });
    requestDateFormatters.set(locale, fmt);
  }
  return fmt.format(new Date(iso));
}

export function normalizeTitleKey(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizeRequestMediaType(value: string | null | undefined): "movie" | "show" {
  return (value ?? "").trim().toLowerCase() === "movie" ? "movie" : "show";
}

export function extractRequestRatingKey(
  item: Pick<RequestItemWithKey, "id" | "rating_key">,
): string | null {
  const direct = item.rating_key?.trim();
  if (direct) return direct;
  if (item.id.startsWith("wl-")) {
    const wlKey = item.id.slice(3).trim();
    if (wlKey) return wlKey;
  }
  return null;
}

function yearsMatchOrNull(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return true;
  return Math.abs(a - b) <= 1;
}

export type WatchlistKeyIndex = Map<
  string,
  Array<{ ratingKey: string; year: number | null }>
>;

export function buildWatchlistKeyIndex(
  quota: UserQuotaSummary | null,
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): WatchlistKeyIndex {
  const map: WatchlistKeyIndex = new Map();
  const seenKeys = new Set<string>();
  for (const w of [...(quota?.watchlist_items ?? []), ...(quota?.pending_items ?? [])]) {
    const rk = w.rating_key?.trim();
    const norm = normalizeTitleKey(w.title);
    if (!rk || !norm || hiddenWatchlistKeys.has(rk) || seenKeys.has(rk)) continue;
    seenKeys.add(rk);
    const bucketKey = `${normalizeRequestMediaType(w.media_type)}::${norm}`;
    let bucket = map.get(bucketKey);
    if (!bucket) {
      bucket = [];
      map.set(bucketKey, bucket);
    }
    bucket.push({ ratingKey: rk, year: w.year ?? null });
  }
  return map;
}

export function resolveItemRatingKey(
  item: Pick<RequestItemWithKey, "id" | "rating_key" | "title" | "media_type" | "year">,
  watchlistKeyIndex: WatchlistKeyIndex,
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): string | null {
  const direct = extractRequestRatingKey(item);
  if (direct) {
    return hiddenWatchlistKeys.has(direct) ? null : direct;
  }
  const norm = normalizeTitleKey(item.title);
  if (!norm) return null;
  const bucket = watchlistKeyIndex.get(
    `${normalizeRequestMediaType(item.media_type)}::${norm}`,
  );
  if (!bucket || bucket.length === 0) return null;
  for (const entry of bucket) {
    if (hiddenWatchlistKeys.has(entry.ratingKey)) continue;
    if (yearsMatchOrNull(item.year, entry.year)) {
      return entry.ratingKey;
    }
  }
  return null;
}

export function buildWatchlistHeldItems(
  requests: RequestItemWithKey[],
  quota: UserQuotaSummary | null,
  watchlistKeyIndex: WatchlistKeyIndex,
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): RequestItemWithKey[] {
  const out: RequestItemWithKey[] = [];
  const seenKeys = new Set<string>();
  const seenComposites = new Map<
    string,
    Array<{ year: number | null; ratingKey: string | null }>
  >();

  const hasSeenComposite = (
    mediaType: "movie" | "show",
    normTitle: string,
    year: number | null,
    ratingKey: string | null,
  ): boolean => {
    const bucket = seenComposites.get(`${mediaType}::${normTitle}`);
    if (!bucket) return false;
    return bucket.some((entry) => {
      if (ratingKey && entry.ratingKey && ratingKey !== entry.ratingKey) {
        return false;
      }
      return yearsMatchOrNull(year, entry.year);
    });
  };

  const recordComposite = (
    mediaType: "movie" | "show",
    normTitle: string,
    year: number | null,
    ratingKey: string | null,
  ) => {
    const key = `${mediaType}::${normTitle}`;
    let bucket = seenComposites.get(key);
    if (!bucket) {
      bucket = [];
      seenComposites.set(key, bucket);
    }
    bucket.push({ year, ratingKey });
  };

  for (const r of requests) {
    const rawKey = extractRequestRatingKey(r);
    if (rawKey && hiddenWatchlistKeys.has(rawKey)) continue;
    const rk = resolveItemRatingKey(r, watchlistKeyIndex, hiddenWatchlistKeys);
    const isWatchlisted = r.id.startsWith("wl-") || Boolean(rk);
    const isHeld = Boolean(r.held_reason);
    if (!isWatchlisted && !isHeld) continue;
    if (r.status === "cancelled" && !rk) continue;
    out.push({ ...r, rating_key: rk });
    if (rk) seenKeys.add(rk);
    const norm = normalizeTitleKey(r.title);
    if (norm) {
      recordComposite(normalizeRequestMediaType(r.media_type), norm, r.year ?? null, rk);
    }
  }

  for (const w of [...(quota?.pending_items ?? []), ...(quota?.watchlist_items ?? [])]) {
    const rk = w.rating_key?.trim() || null;
    const norm = normalizeTitleKey(w.title);
    const wMediaType = normalizeRequestMediaType(w.media_type);
    const wYear = w.year ?? null;
    if (rk && (hiddenWatchlistKeys.has(rk) || seenKeys.has(rk))) continue;
    if (norm && hasSeenComposite(wMediaType, norm, wYear, rk)) continue;
    if (rk) seenKeys.add(rk);
    if (norm) recordComposite(wMediaType, norm, wYear, rk);
    const wStatus = (w.status || "").toLowerCase();
    const isCompleted = wStatus === "available" || wStatus === "completed";
    const heldReason: UserRequestItem["held_reason"] =
      wStatus === "quota_exceeded"
        ? "quota_exceeded"
        : wStatus === "watchlist_cap"
          ? "watchlist_cap"
          : wStatus === "pending_approval" || wStatus === "pending" || wStatus === "held"
            ? "pending_approval"
            : null;

    out.push({
      id: rk ? `wl-${rk}` : `wl-${wMediaType}-${norm || w.title}${wYear != null ? `-${wYear}` : ""}`,
      rating_key: rk,
      title: w.title,
      year: wYear,
      media_type: w.media_type || "movie",
      thumb: w.thumb ?? null,
      poster: w.thumb ?? null,
      has_file: isCompleted,
      status: isCompleted ? "completed" : "queued",
      progress: isCompleted ? 100 : 0,
      download_speed: null,
      eta: null,
      created_at: null,
      held_reason: heldReason,
    });
  }

  return out;
}

export function buildSubtitleIndex(mySubs: SubtitleRequestItem[]): SubtitleIndex {
  const index: SubtitleIndex = new Map();
  for (const sub of mySubs) {
    const key = `${sub.media_type}::${normalizeTitleKey(sub.title)}`;
    let bucket = index.get(key);
    if (!bucket) {
      bucket = [];
      index.set(key, bucket);
    }
    bucket.push(sub);
  }
  return index;
}

export function buildDiscoverStatusIndex(
  requests: RequestItemWithKey[],
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): DiscoverStatusIndex {
  const byRatingKey = new Map<string, DiscoverRequestStatus>();
  const byKindTitle = new Map<
    string,
    Array<{ year: number | null; status: DiscoverRequestStatus; ratingKey: string | null }>
  >();

  for (const r of requests) {
    if (r.status === "cancelled") continue;
    const status: DiscoverRequestStatus = r.held_reason ? "held" : r.status;
    const ratingKey = extractRequestRatingKey(r);
    if (ratingKey && hiddenWatchlistKeys.has(ratingKey)) continue;
    if (ratingKey) {
      byRatingKey.set(ratingKey, pickHigherDiscoverStatus(byRatingKey.get(ratingKey) ?? null, status));
    }

    const normTitle = normalizeTitleKey(r.title);
    if (!normTitle) continue;
    const key = `${normalizeMediaKind(r.media_type)}::${normTitle}`;
    let bucket = byKindTitle.get(key);
    if (!bucket) {
      bucket = [];
      byKindTitle.set(key, bucket);
    }
    bucket.push({ year: r.year ?? null, status, ratingKey });
  }

  return { byRatingKey, byKindTitle };
}

export function matchDiscoverCandidateStatus(
  candidate: Pick<RequestSearchCandidate, "rating_key" | "title" | "media_type" | "year">,
  index: DiscoverStatusIndex,
): DiscoverRequestStatus | null {
  const ratingKey = candidate.rating_key?.trim() || null;
  if (ratingKey) {
    const exact = index.byRatingKey.get(ratingKey);
    if (exact) return exact;
  }

  const normTitle = normalizeTitleKey(candidate.title);
  if (!normTitle) return null;

  const bucket = index.byKindTitle.get(`${normalizeMediaKind(candidate.media_type)}::${normTitle}`);
  if (!bucket || bucket.length === 0) return null;

  let best: DiscoverRequestStatus | null = null;
  for (const entry of bucket) {
    if (ratingKey && entry.ratingKey && ratingKey !== entry.ratingKey) {
      continue;
    }
    if (!yearsMatchOrNull(candidate.year, entry.year)) {
      continue;
    }
    best = pickHigherDiscoverStatus(best, entry.status);
  }
  return best;
}

export function resolveDiscoverCandidateStatus(
  candidate: Pick<
    RequestSearchCandidate,
    "rating_key" | "existing_status" | "held_reason" | "available_on_server"
  >,
  clientStatus: DiscoverRequestStatus | null,
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): DiscoverRequestStatus | null {
  const rk = candidate.rating_key?.trim() || "";
  if (rk && hiddenWatchlistKeys.has(rk)) {
    return null;
  }
  let serverStatus: DiscoverRequestStatus | null = null;
  if (candidate.available_on_server) {
    serverStatus = "completed";
  } else if (
    candidate.existing_status &&
    VALID_DISCOVER_STATUSES.has(candidate.existing_status)
  ) {
    serverStatus = candidate.existing_status;
  } else if (candidate.held_reason) {
    serverStatus = "held";
  }
  if (clientStatus && serverStatus) {
    return pickHigherDiscoverStatus(serverStatus, clientStatus);
  }
  return clientStatus ?? serverStatus;
}

export function clearMatchingRequestedKeys(
  prev: Record<string, RequestedSessionEntry>,
  item: Pick<RequestItemWithKey, "id" | "rating_key" | "title" | "media_type" | "year">,
): Record<string, RequestedSessionEntry> {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;

  const itemRatingKey = extractRequestRatingKey(item);
  const itemKind = normalizeMediaKind(item.media_type);
  const itemNormTitle = normalizeTitleKey(item.title);

  let changed = false;
  const next: Record<string, RequestedSessionEntry> = {};
  for (const key of keys) {
    const entry = prev[key];
    const matchesByKey = Boolean(itemRatingKey && key === itemRatingKey);
    const matchesByMeta =
      !(itemRatingKey && key !== itemRatingKey) &&
      Boolean(itemNormTitle) &&
      normalizeMediaKind(entry.media_type) === itemKind &&
      normalizeTitleKey(entry.title) === itemNormTitle &&
      yearsMatchOrNull(item.year, entry.year);
    if (matchesByKey || matchesByMeta) {
      changed = true;
    } else {
      next[key] = entry;
    }
  }
  return changed ? next : prev;
}

export function matchSubtitleStatusForCard(
  item: UserRequestItem,
  subtitleIndex: SubtitleIndex,
): CardSubtitleState | null {
  const mediaType = item.media_type === "movie" ? "movie" : "show";
  const bucket = subtitleIndex.get(`${mediaType}::${normalizeTitleKey(item.title)}`);
  if (!bucket || bucket.length === 0) return null;

  let hasDone = false;
  for (const sub of bucket) {
    if (item.year != null && sub.year != null && Math.abs(item.year - sub.year) > 1) {
      continue;
    }
    if (mediaType === "show" && item.season != null && !sub.whole_show) {
      if (sub.seasons?.length) {
        if (!sub.seasons.includes(item.season)) continue;
      } else if (sub.season != null) {
        if (sub.season !== item.season) continue;
      }
    }
    if (ACTIVE_SUB_STATES.has(sub.status)) {
      return "in_progress";
    }
    if (mediaType === "movie" && DONE_SUB_STATES.has(sub.status)) {
      hasDone = true;
    }
  }
  return hasDone ? "available" : null;
}

/** A download that has not moved yet: 0% and no transfer speed ("Waiting to start"). */
export function isIdleDownload(item: UserRequestItem): boolean {
  if (item.status !== "downloading") {
    return false;
  }
  return isIdleDownloadState({
    progress: item.progress,
    speed: item.download_speed as string | number | null | undefined,
    stuck: false,
  });
}

export function canKickstart(item: UserRequestItem): boolean {
  if (!item.in_library || Boolean(item.held_reason) || Boolean(item.needs_owner)) {
    return false;
  }
  if (item.status === "completed" || item.status === "cancelled" || item.status === "importing") {
    return false;
  }
  if (item.status === "queued" || item.status === "stuck") {
    return true;
  }
  if (item.monitored === false) {
    return true;
  }
  if (item.status === "downloading") {
    return isIdleDownloadSpeed(item.download_speed as string | number | null | undefined);
  }
  return false;
}

export { formatDegradedServices };

const REQUESTS_MOBILE_ALERT_HINT_KEY = "morpicehub:requests-mobile-alert-hint";

export interface RequestsMobileAlertHint {
  hasQuota: boolean;
  quotaExceeded: boolean;
  hasStuck: boolean;
}

function quotaHasLimits(quota: UserQuotaSummary | null | undefined): boolean {
  return Boolean(
    quota &&
      (quota.any_exceeded ||
        (quota.movie && quota.movie.limit != null && quota.movie.limit > 0) ||
        (quota.show && quota.show.limit != null && quota.show.limit > 0) ||
        (quota.movie && quota.movie.watchlist_cap != null && quota.movie.watchlist_cap > 0) ||
        (quota.show && quota.show.watchlist_cap != null && quota.show.watchlist_cap > 0)),
  );
}

export function readRequestsAlertHint(): RequestsMobileAlertHint | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(REQUESTS_MOBILE_ALERT_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RequestsMobileAlertHint> | null;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      hasQuota: Boolean(parsed.hasQuota),
      quotaExceeded: Boolean(parsed.quotaExceeded),
      hasStuck: Boolean(parsed.hasStuck),
    };
  } catch {
    return null;
  }
}

export function writeRequestsAlertHint(
  requests: UserRequestItem[],
  quota: UserQuotaSummary | null | undefined,
): RequestsMobileAlertHint {
  const hint: RequestsMobileAlertHint = {
    hasQuota: quotaHasLimits(quota),
    quotaExceeded: Boolean(quota?.any_exceeded),
    hasStuck: requests.some((r) => r.status === "stuck"),
  };
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      if (hint.hasQuota || hint.hasStuck) {
        window.sessionStorage.setItem(REQUESTS_MOBILE_ALERT_HINT_KEY, JSON.stringify(hint));
      } else {
        window.sessionStorage.removeItem(REQUESTS_MOBILE_ALERT_HINT_KEY);
      }
    }
  } catch {
    /* Ignore sessionStorage quota or privacy mode errors. */
  }
  return hint;
}

export function resolveMobileAlertSkeletonVariant(
  hint: RequestsMobileAlertHint | null,
  activeTab: TabKey,
): MobileAlertStripSkeletonVariant | null {
  if (!hint || activeTab === "leaving") return null;
  const allowStuck = activeTab !== "completed" && activeTab !== "watchlist";
  if (allowStuck && hint.hasStuck) {
    return hint.hasQuota ? "stuck-with-quota" : "stuck";
  }
  if (hint.hasQuota) {
    return hint.quotaExceeded ? "quota-exceeded" : "quota";
  }
  return null;
}

export function resolveQuotaAlertsFallbackVariant(
  showStuck: boolean,
  showQuota: boolean,
  quotaExceeded: boolean,
): MobileAlertStripSkeletonVariant {
  if (showStuck) {
    return showQuota ? "stuck-with-quota" : "stuck";
  }
  return showQuota && quotaExceeded ? "quota-exceeded" : "quota";
}

export default function RequestsPage() {
  const { t, i18n } = useTranslation();
  const { user, sessionExpired } = useAuth();
  const loadOlderOfflineGuard = useOfflineActionGuard();
  const sheetOfflineGuard = useOfflineActionGuard();
  const offline = sheetOfflineGuard.offline;
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const isAdmin = user?.role === "admin";
  const requestsDisabled = user?.can_request === false;
  const canRequest = Boolean(user?.can_request);
  const navigate = useNavigate();
  const { openReportIssue } = useReportIssue();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const [searchParams, setSearchParams] = useSearchParams();

  const [initialCache] = useState(() => ({
    requests:
      peekApiCache<
        {
          requests: UserRequestItem[];
          quota?: UserQuotaSummary | null;
          has_more?: boolean;
        } & ServiceHealthMeta
      >("/requests/me") ??
      (offline
        ? (readOfflineApiSnapshot<
            {
              requests: UserRequestItem[];
              quota?: UserQuotaSummary | null;
              has_more?: boolean;
            } & ServiceHealthMeta
          >("/requests/me")?.data ?? null)
        : null),
    leaving:
      peekApiCache<
        {
          configured: boolean;
          items: LeavingSoonItem[];
        } & ServiceHealthMeta
      >("/requests/leaving-soon") ??
      (offline
        ? (readOfflineApiSnapshot<
            {
              configured: boolean;
              items: LeavingSoonItem[];
            } & ServiceHealthMeta
          >("/requests/leaving-soon")?.data ?? null)
        : null),
    subtitles:
      peekApiCache<{
        configured: boolean;
        language: string;
        requests: SubtitleRequestItem[];
      }>("/subtitles/me?read_only=true") ??
      (offline
        ? (readOfflineApiSnapshot<{
            configured: boolean;
            language: string;
            requests: SubtitleRequestItem[];
          }>("/subtitles/me?read_only=true")?.data ?? null)
        : null),
  }));

  const [requestsSnapshotAt, noteRequestsSnapshot] = useSnapshotSavedAt(
    () => readOfflineApiSnapshot("/requests/me")?.savedAt ?? null,
  );
  const [leavingSnapshotAt, noteLeavingSnapshot] = useSnapshotSavedAt(
    () => readOfflineApiSnapshot("/requests/leaving-soon")?.savedAt ?? null,
  );

  const [requests, setRequests] = useState<UserRequestItem[]>(
    () => initialCache.requests?.requests ?? [],
  );
  const [quota, setQuota] = useState<UserQuotaSummary | null>(
    () => initialCache.requests?.quota ?? null,
  );
  const requestsRef = useRef<UserRequestItem[]>(requests);
  requestsRef.current = requests;
  const quotaRef = useRef<UserQuotaSummary | null>(quota);
  quotaRef.current = quota;
  const hasLoadedFullRef = useRef<boolean>(false);
  const lastFullLoadAtRef = useRef<number>(0);
  const loadFailedRef = useRef<boolean>(false);
  const hasMovingRequestRef = useRef<boolean>(
    requests.some((r) => isMovingRequestStatus(r.status)),
  );
  hasMovingRequestRef.current = requests.some((r) => isMovingRequestStatus(r.status));
  const [hasMore, setHasMore] = useState<boolean>(() => Boolean(initialCache.requests?.has_more));
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const loadedLimitRef = useRef<number>(REQUESTS_PAGE_SIZE);
  const retainedOlderRequestsRef = useRef<UserRequestItem[]>([]);
  const olderRefreshInFlightRef = useRef<boolean>(false);
  const olderRefreshAbortRef = useRef<AbortController | null>(null);
  const requestsSeqRef = useRef<number>(0);
  const leavingSeqRef = useRef<number>(0);
  const [loading, setLoading] = useState(() => !initialCache.requests);
  const [alertHint, setAlertHint] = useState<RequestsMobileAlertHint | null>(() => {
    if (initialCache.requests) {
      return writeRequestsAlertHint(initialCache.requests.requests, initialCache.requests.quota);
    }
    return readRequestsAlertHint();
  });
  const [refreshing, setRefreshing] = useState(false);
  const [requestsRetrying, setRequestsRetrying] = useState(false);
  const [leavingRetrying, setLeavingRetrying] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>(() => {
    const param = searchParams.get("tab");
    return param === "leaving" || param === "watchlist" ? param : "all";
  });

  // Leaving Soon (Maintainerr) state
  const [leavingConfigured, setLeavingConfigured] = useState(() =>
    Boolean(initialCache.leaving?.configured),
  );
  const [leavingItems, setLeavingItems] = useState<LeavingSoonItem[]>(
    () => initialCache.leaving?.items ?? [],
  );
  const [leavingLoading, setLeavingLoading] = useState(() => !initialCache.leaving);
  const [rescuingIds, setRescuingIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const param = searchParams.get("tab");
    if (param === "leaving" || param === "watchlist") {
      setActiveTab(param);
    }
  }, [searchParams]);

  const selectTab = (next: TabKey) => {
    setActiveTab(next);
    if (next !== "leaving" && next !== "watchlist" && searchParams.has("tab")) {
      setSearchParams({}, { replace: true });
    }
  };

  // Search state (live input text & 350 ms debounce are isolated inside DebouncedSearchInput)
  const [hasQuery, setHasQuery] = useState(false);
  const [committedQuery, setCommittedQuery] = useState("");
  const [searchType, setSearchType] = useState<MediaTypeFilter>("all");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchMaintenance, setSearchMaintenance] = useState(false);
  const [searchNonce, setSearchNonce] = useState(0);
  const [candidates, setCandidates] = useState<RequestSearchCandidate[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [requestingKeys, setRequestingKeys] = useState<Record<string, boolean>>({});
  const [requestedKeys, setRequestedKeys] = useState<Record<string, RequestedSessionEntry>>({});
  const [autoSearchingKeys, setAutoSearchingKeys] = useState<Record<string, boolean>>({});
  const [kickstartCooldownKeys, setKickstartCooldownKeys] = useState<Record<string, boolean>>({});
  const [postKickstartFastPoll, setPostKickstartFastPoll] = useState(false);
  const { showToast, dismissToast } = useToast();
  const { announce } = useLiveAnnouncer();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      olderRefreshAbortRef.current?.abort();
      olderRefreshAbortRef.current = null;
    };
  }, []);
  const cooldownTimersRef = useRef<Record<string, number>>({});
  const fastPollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      for (const timerId of Object.values(cooldownTimersRef.current)) {
        window.clearTimeout(timerId);
      }
      if (fastPollTimerRef.current != null) {
        window.clearTimeout(fastPollTimerRef.current);
      }
    };
  }, []);

  const startKickstartCooldown = useCallback((id: string) => {
    if (cooldownTimersRef.current[id] != null) {
      window.clearTimeout(cooldownTimersRef.current[id]);
    }
    setKickstartCooldownKeys((prev) => ({ ...prev, [id]: true }));
    cooldownTimersRef.current[id] = window.setTimeout(() => {
      delete cooldownTimersRef.current[id];
      setKickstartCooldownKeys((prev) => ({ ...prev, [id]: false }));
    }, KICKSTART_COOLDOWN_MS);
  }, []);

  const activatePostKickstartFastPoll = useCallback(() => {
    if (fastPollTimerRef.current != null) {
      window.clearTimeout(fastPollTimerRef.current);
    }
    setPostKickstartFastPoll(true);
    fastPollTimerRef.current = window.setTimeout(() => {
      fastPollTimerRef.current = null;
      setPostKickstartFastPoll(false);
    }, POST_KICKSTART_FAST_POLL_MS);
  }, []);

  // Cancel dialog state
  const [itemToCancel, setItemToCancel] = useState<UserRequestItem | null>(null);
  const [hasOpenedCancel, setHasOpenedCancel] = useState(false);
  useEffect(() => {
    if (itemToCancel !== null) setHasOpenedCancel(true);
  }, [itemToCancel]);
  const [cancelling, setCancelling] = useState(false);
  // Kept separate from toast: cancel error lives inside the cancel modal
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [leavingLoadFailed, setLeavingLoadFailed] = useState(false);
  const [requestsDegraded, setRequestsDegraded] = useState<Record<string, string>>(
    () => initialCache.requests?.degraded ?? {},
  );
  const [requestsMaintenance, setRequestsMaintenance] = useState<string[]>(
    () => initialCache.requests?.maintenance ?? [],
  );
  const requestsDegradedRef = useRef<Record<string, string>>(requestsDegraded);
  requestsDegradedRef.current = requestsDegraded;
  const requestsMaintenanceRef = useRef<string[]>(requestsMaintenance);
  requestsMaintenanceRef.current = requestsMaintenance;
  const [leavingDegraded, setLeavingDegraded] = useState<Record<string, string>>(
    () => initialCache.leaving?.degraded ?? {},
  );
  const [leavingMaintenance, setLeavingMaintenance] = useState<string[]>(
    () => initialCache.leaving?.maintenance ?? [],
  );

  // Subtitles badge state
  const [subtitlesConfigured, setSubtitlesConfigured] = useState(
    () => initialCache.subtitles?.configured ?? true,
  );
  const [mySubtitles, setMySubtitles] = useState<SubtitleRequestItem[]>(
    () => initialCache.subtitles?.requests ?? [],
  );

  const lastRequestsPayloadRef = useRef<unknown>(initialCache.requests ?? null);

  const refreshRetainedOlderRequests = useCallback(
    async (firstPage: UserRequestItem[], baseSeq: number) => {
      if (olderRefreshInFlightRef.current || loadedLimitRef.current <= REQUESTS_PAGE_SIZE) {
        return;
      }
      olderRefreshInFlightRef.current = true;
      const targetLimit = loadedLimitRef.current;
      const controller = new AbortController();
      olderRefreshAbortRef.current = controller;
      try {
        const olderRes = await fetchOlderRequestsWindow(
          targetLimit,
          { force: true, signal: controller.signal },
          (opts) => api.myRequests(opts),
        );
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          baseSeq !== requestsSeqRef.current ||
          loadedLimitRef.current <= REQUESTS_PAGE_SIZE
        ) {
          return;
        }
        retainedOlderRequestsRef.current = olderRes.requests;
        setRequests(mergeRequestPages(firstPage, retainedOlderRequestsRef.current));
        setHasMore(Boolean(olderRes.has_more));
        if (olderRes.degraded && Object.keys(olderRes.degraded).length > 0) {
          setRequestsDegraded((prev) => ({ ...prev, ...olderRes.degraded }));
        }
        if (olderRes.maintenance && olderRes.maintenance.length > 0) {
          setRequestsMaintenance((prev) =>
            Array.from(new Set([...prev, ...olderRes.maintenance!])),
          );
        }
      } catch (err) {
        if (isAbortError(err) || !mountedRef.current || baseSeq !== requestsSeqRef.current) {
          return;
        }
      } finally {
        if (olderRefreshAbortRef.current === controller) {
          olderRefreshAbortRef.current = null;
        }
        olderRefreshInFlightRef.current = false;
      }
    },
    [],
  );
  const refreshRetainedOlderRef = useRef(refreshRetainedOlderRequests);
  refreshRetainedOlderRef.current = refreshRetainedOlderRequests;

  useEffect(() => {
    const unsubReq = subscribeApiCache<
      {
        requests: UserRequestItem[];
        quota?: UserQuotaSummary | null;
        has_more?: boolean;
      } & ServiceHealthMeta
    >("/requests/me", (data) => {
      if (!data) {
        lastRequestsPayloadRef.current = null;
        return;
      }
      lastRequestsPayloadRef.current = data;
      hasLoadedFullRef.current = true;
      lastFullLoadAtRef.current = Date.now();
      loadFailedRef.current = false;
      quotaRef.current = data.quota ?? null;
      setQuota(data.quota ?? null);
      requestsDegradedRef.current = data.degraded ?? {};
      requestsMaintenanceRef.current = data.maintenance ?? [];
      setRequestsDegraded(data.degraded ?? {});
      setRequestsMaintenance(data.maintenance ?? []);
      setAlertHint(writeRequestsAlertHint(data.requests, data.quota));
      if (loadedLimitRef.current <= REQUESTS_PAGE_SIZE) {
        requestsRef.current = data.requests;
        setRequests(data.requests);
        setHasMore(Boolean(data.has_more));
      } else {
        const reconciled = reconcileRetainedOlderRequests(
          retainedOlderRequestsRef.current,
          data.requests,
          {
            downloadsDegraded: isDownloadsTelemetryDegraded(
              data.degraded,
              data.maintenance,
            ),
          },
        );
        retainedOlderRequestsRef.current = reconciled.items;
        const merged = mergeRequestPages(data.requests, retainedOlderRequestsRef.current);
        requestsRef.current = merged;
        setRequests(merged);
        if (reconciled.hasDepartedMoving) {
          void refreshRetainedOlderRef.current(data.requests, requestsSeqRef.current);
        }
      }
      setLoadFailed(false);
      setLoading(false);
    });
    const unsubLeaving = subscribeApiCache<
      {
        configured: boolean;
        items: LeavingSoonItem[];
      } & ServiceHealthMeta
    >("/requests/leaving-soon", (data) => {
      if (!data) return;
      setLeavingConfigured(Boolean(data.configured));
      setLeavingItems(data.items ?? []);
      setLeavingDegraded(data.degraded ?? {});
      setLeavingLoadFailed(false);
      setLeavingMaintenance(data.maintenance ?? []);
      setLeavingLoading(false);
    });
    const unsubSubs = subscribeApiCache<{
      configured: boolean;
      language: string;
      requests: SubtitleRequestItem[];
    }>("/subtitles/me?read_only=true", (data) => {
      if (!data) return;
      setSubtitlesConfigured(data.configured);
      setMySubtitles(data.requests ?? []);
    });
    return () => {
      unsubReq();
      unsubLeaving();
      unsubSubs();
    };
  }, []);

  const searchInputRef = useRef<DebouncedSearchInputHandle>(null);
  // Only the newest search may write results. Without this a slower earlier
  // response could land last and replace the results for the query the user
  // is actually looking at.
  const searchSeqRef = useRef(0);

  const fetchMySubtitles = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    try {
      const res = await api.mySubtitles(
        force || signal ? { force, signal, readOnly: true } : { readOnly: true },
      );
      if (signal?.aborted) return;
      setSubtitlesConfigured(res.configured);
      setMySubtitles(res.requests ?? []);
    } catch (err) {
      if (isAbortError(err)) return;
      /* Subtitle status is supplementary on the Requests page. */
    }
  }, []);

  const fetchLeavingSoon = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    const seq = ++leavingSeqRef.current;
    if (force) setLeavingRetrying(true);
    try {
      const res = await api.leavingSoon(force || signal ? { force, signal } : undefined);
      if (signal?.aborted || seq !== leavingSeqRef.current) return;
      noteLeavingSnapshot(res);
      setLeavingConfigured(Boolean(res.configured));
      setLeavingItems(res.items ?? []);
      setLeavingDegraded(res.degraded ?? {});
      setLeavingLoadFailed(false);
      setLeavingMaintenance(res.maintenance ?? []);
    } catch (err) {
      if (isAbortError(err) || seq !== leavingSeqRef.current) return;
      setLeavingLoadFailed(true);
    } finally {
      if (!signal?.aborted && seq === leavingSeqRef.current) setLeavingLoading(false);
      if (force && seq === leavingSeqRef.current) setLeavingRetrying(false);
    }
  }, []);

  const fetchMyRequests = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    const seq = ++requestsSeqRef.current;
    const targetLimit = force ? loadedLimitRef.current : REQUESTS_PAGE_SIZE;
    const shouldUseLivePoll =
      !force &&
      signal !== undefined &&
      hasLoadedFullRef.current &&
      !loadFailedRef.current &&
      (hasMovingRequestRef.current ||
        Date.now() - lastFullLoadAtRef.current < IDLE_FULL_RECONCILE_MS);
    try {
      let reconcileFull = false;
      if (shouldUseLivePoll) {
        const liveRes = await api.myRequests({
          scope: "live",
          signal,
          revalidate: "await",
        });
        if (signal?.aborted || seq !== requestsSeqRef.current) return;
        const downloadsDegraded = isDownloadsTelemetryDegraded(
          liveRes.degraded,
          liveRes.maintenance,
        );
        const merged = mergeLiveRequests(requestsRef.current, liveRes.requests, {
          downloadsDegraded,
        });
        if (merged.items !== requestsRef.current) {
          requestsRef.current = merged.items;
          setRequests(merged.items);
          setAlertHint(writeRequestsAlertHint(merged.items, quotaRef.current));
        }
        if (retainedOlderRequestsRef.current.length > 0) {
          const mergedOlder = mergeLiveRequests(
            retainedOlderRequestsRef.current,
            liveRes.requests,
            { downloadsDegraded },
          );
          if (mergedOlder.items !== retainedOlderRequestsRef.current) {
            retainedOlderRequestsRef.current = mergedOlder.items;
          }
        }
        const nextHealth = mergeLiveServiceHealth(
          requestsDegradedRef.current,
          requestsMaintenanceRef.current,
          liveRes.degraded,
          liveRes.maintenance,
        );
        requestsDegradedRef.current = nextHealth.degraded;
        requestsMaintenanceRef.current = nextHealth.maintenance;
        setRequestsDegraded(nextHealth.degraded);
        setRequestsMaintenance(nextHealth.maintenance);
        loadFailedRef.current = false;
        setLoadFailed(false);
        if (!merged.needsFullReconcile) {
          return;
        }
        reconcileFull = true;
      }

      const res = await fetchRequestsWindow(
        targetLimit,
        force
          ? { force: true }
          : reconcileFull
            ? { force: true, signal }
            : signal
              ? { signal, revalidate: "await" }
              : undefined,
        (opts) => api.myRequests(opts),
      );
      if (signal?.aborted || seq !== requestsSeqRef.current) return;
      noteRequestsSnapshot(res);
      hasLoadedFullRef.current = true;
      lastFullLoadAtRef.current = Date.now();
      if (lastRequestsPayloadRef.current === res) return;
      lastRequestsPayloadRef.current = res;
      if (force) {
        retainedOlderRequestsRef.current =
          loadedLimitRef.current > REQUESTS_PAGE_SIZE
            ? res.requests.slice(REQUESTS_PAGE_SIZE)
            : [];
        requestsRef.current = res.requests;
        setRequests(res.requests);
        setHasMore(Boolean(res.has_more));
      } else if (loadedLimitRef.current > REQUESTS_PAGE_SIZE) {
        const reconciled = reconcileRetainedOlderRequests(
          retainedOlderRequestsRef.current,
          res.requests,
          {
            downloadsDegraded: isDownloadsTelemetryDegraded(
              res.degraded,
              res.maintenance,
            ),
          },
        );
        retainedOlderRequestsRef.current = reconciled.items;
        const merged = mergeRequestPages(res.requests, retainedOlderRequestsRef.current);
        requestsRef.current = merged;
        setRequests(merged);
        if (reconciled.hasDepartedMoving) {
          void refreshRetainedOlderRef.current(res.requests, seq);
        }
      } else {
        requestsRef.current = res.requests;
        setRequests(res.requests);
        setHasMore(Boolean(res.has_more));
      }
      quotaRef.current = res.quota ?? null;
      setQuota(res.quota ?? null);
      requestsDegradedRef.current = res.degraded ?? {};
      requestsMaintenanceRef.current = res.maintenance ?? [];
      setRequestsDegraded(res.degraded ?? {});
      setRequestsMaintenance(res.maintenance ?? []);
      setAlertHint(writeRequestsAlertHint(res.requests, res.quota));
      loadFailedRef.current = false;
      setLoadFailed(false);
    } catch (err) {
      if (isAbortError(err) || seq !== requestsSeqRef.current) return;
      lastRequestsPayloadRef.current = null;
      // Otherwise a failed load looks exactly like "you have no requests".
      loadFailedRef.current = true;
      setLoadFailed(true);
    } finally {
      if (!signal?.aborted && seq === requestsSeqRef.current) setLoading(false);
    }
  }, []);

  const handleLoadOlder = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    setLoadMoreError(false);
    const currentOffset = loadedLimitRef.current;
    const nextLimit = currentOffset + REQUESTS_PAGE_SIZE;
    const seq = ++requestsSeqRef.current;
    try {
      const res = await fetchOlderRequestsPage(currentOffset, (opts) =>
        api.myRequests(opts),
      );
      if (seq !== requestsSeqRef.current) return;
      loadedLimitRef.current = nextLimit;
      retainedOlderRequestsRef.current = mergeRequestPages(
        retainedOlderRequestsRef.current,
        res.requests,
      );
      setRequests((prev) => mergeRequestPages(prev, res.requests));
      if (res.quota != null) {
        setQuota(res.quota);
      }
      if (res.degraded && Object.keys(res.degraded).length > 0) {
        setRequestsDegraded((prev) => ({ ...prev, ...res.degraded }));
      }
      if (res.maintenance && res.maintenance.length > 0) {
        setRequestsMaintenance((prev) => Array.from(new Set([...prev, ...res.maintenance!])));
      }
      setHasMore(Boolean(res.has_more));
    } catch (err) {
      if (isAbortError(err) || seq !== requestsSeqRef.current) return;
      setLoadMoreError(true);
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, loadingMore]);

  const refreshAll = useCallback(
    async (force = false) => {
      await Promise.allSettled([
        fetchMyRequests(force),
        fetchMySubtitles(force),
        fetchLeavingSoon(force),
      ]);
    },
    [fetchMyRequests, fetchMySubtitles, fetchLeavingSoon],
  );

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    announce(t("common.pullRefreshing", { defaultValue: "Refreshing…" }), "polite");
    try {
      await refreshAll(true);
    } finally {
      setRefreshing(false);
    }
  };

  const handleRescue = useCallback(
    async (item: LeavingSoonItem) => {
      const key = `${item.collection_id}:${item.media_server_id}`;
      setRescuingIds((prev) => ({ ...prev, [key]: true }));
      dismissToast();
      try {
        await api.rescueLeavingSoon({
          media_server_id: item.media_server_id,
          collection_id: item.collection_id,
          title: item.title,
        });
        setLeavingItems((prev) =>
          prev.filter(
            (x) =>
              !(x.collection_id === item.collection_id && x.media_server_id === item.media_server_id),
          ),
        );
        showToast({
          id: `rescue-${Date.now()}-${item.media_server_id}`,
          type: "success",
          title: t("requests.rescuedTitle"),
          message: t("requests.rescuedToast", { title: item.title }),
        });
      } catch (err: unknown) {
        const { message, diagnostic } = resolveRequestMutationError(
          err,
          t,
          t("requests.rescueFailedToast"),
        );
        showToast({
          id: `rescue-err-${Date.now()}-${item.media_server_id}`,
          type: "error",
          title: t("common.error"),
          message,
          diagnostic,
        });
      } finally {
        setRescuingIds((prev) => ({ ...prev, [key]: false }));
      }
    },
    [t, showToast, dismissToast],
  );

  // A page full of settled requests changes about as often as the library
  // does; one with a live download changes every few seconds.
  const hasMovingRequest = requests.some(
    (r) => r.status === "downloading" || r.status === "importing" || r.status === "stuck",
  );
  usePolling(fetchMyRequests, {
    activeMs: POLL_INTERVAL,
    idleMs: IDLE_POLL_INTERVAL,
    isActive: hasMovingRequest || postKickstartFastPoll,
    enabled: !sessionExpired,
  });

  // Load supplementary subtitle badges and Leaving Soon items on mount
  // in parallel with usePolling's initial fetchMyRequests() run, aborting
  // on unmount and reloading after connectivity recovery while authenticated.
  useEffect(() => {
    if (sessionExpired) return;
    let controller: AbortController | null = new AbortController();
    const loadSupplementary = (signal: AbortSignal) => {
      void fetchMySubtitles(signal);
      void fetchLeavingSoon(signal);
    };
    loadSupplementary(controller.signal);

    const unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type !== "reconnect") return;
      controller?.abort();
      controller = new AbortController();
      loadSupplementary(controller.signal);
    });

    return () => {
      unsubscribeTransport();
      controller?.abort();
      controller = null;
    };
  }, [fetchMySubtitles, fetchLeavingSoon, sessionExpired]);

  const handleHasQueryChange = useCallback((nextHasQuery: boolean) => {
    setHasQuery(nextHasQuery);
  }, []);

  const handleCommitQuery = useCallback((nextQuery: string) => {
    setCommittedQuery(nextQuery);
  }, []);

  const handleClearSearch = useCallback(() => {
    searchInputRef.current?.clear();
    searchSeqRef.current++;
    setHasQuery(false);
    setCommittedQuery("");
    setCandidates([]);
    setHasSearched(false);
    setSearchError(false);
    setSearchMaintenance(false);
    setSearching(false);
  }, []);

  // Discover search (debounced 350 ms in DebouncedSearchInput).
  const lastSearchNonceRef = useRef(searchNonce);
  useEffect(() => {
    const isForcedRetry = searchNonce !== lastSearchNonceRef.current;
    lastSearchNonceRef.current = searchNonce;
    const trimmed = committedQuery.trim();
    if (!trimmed || offline) {
      searchSeqRef.current++;
      setCandidates([]);
      setHasSearched(false);
      setSearchError(false);
      setSearchMaintenance(false);
      setSearching(false);
      return;
    }

    const effectiveType = searchType === "all" ? undefined : searchType;
    const cached = !isForcedRetry
      ? peekApiCache<{
          candidates: RequestSearchCandidate[];
          degraded?: Record<string, string>;
          maintenance?: string[];
        }>(searchMediaCacheKey(trimmed, effectiveType))
      : undefined;

    const controller = new AbortController();
    const seq = ++searchSeqRef.current;
    if (cached) {
      const searchDegraded = Boolean(cached.degraded && Object.keys(cached.degraded).length > 0);
      const searchInMaintenance = Boolean(cached.maintenance && cached.maintenance.length > 0);
      setCandidates(cached.candidates);
      setSearchMaintenance(searchInMaintenance);
      setSearchError(searchDegraded);
      setHasSearched(true);
      setSearching(false);
    } else {
      // A new query must not show the previous one's results. A retry of the
      // same query keeps them, dimmed, until the answer arrives.
      if (!isForcedRetry) setCandidates([]);
      setSearching(true);
      setSearchError(false);
      setSearchMaintenance(false);
    }
    void api
      .searchMedia(trimmed, effectiveType, {
        signal: controller.signal,
        force: isForcedRetry,
        revalidate: "await",
      })
      .then((res) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return; // a newer search has started
        const searchDegraded = Boolean(res.degraded && Object.keys(res.degraded).length > 0);
        const searchInMaintenance = Boolean(res.maintenance && res.maintenance.length > 0);
        setCandidates(res.candidates);
        setSearchMaintenance(searchInMaintenance);
        setSearchError(searchDegraded);
        setHasSearched(true);
      })
      .catch((err) => {
        if (isAbortError(err) || seq !== searchSeqRef.current) return;
        if (!cached) {
          setCandidates([]);
        }
        setSearchMaintenance(false);
        setSearchError(true);
        setHasSearched(true);
      })
      .finally(() => {
        if (seq === searchSeqRef.current && !controller.signal.aborted) setSearching(false);
      });

    return () => {
      controller.abort();
    };
  }, [committedQuery, searchType, searchNonce, offline]);

  const resolveApiMessage = useCallback(
    (
      messageKey: string | null | undefined,
      fallbackKey: string | null | undefined,
      fallbackDefault: string,
      rawMessage?: string | null,
    ): string => {
      if (messageKey && i18n.exists(messageKey)) {
        return t(messageKey, { defaultValue: fallbackDefault });
      }
      if (fallbackKey && i18n.exists(fallbackKey)) {
        return t(fallbackKey, { defaultValue: fallbackDefault });
      }
      if (fallbackDefault) {
        return fallbackDefault;
      }
      return rawMessage || "";
    },
    [i18n, t],
  );

  const autoSearchingKeysRef = useRef(autoSearchingKeys);
  autoSearchingKeysRef.current = autoSearchingKeys;
  const kickstartCooldownKeysRef = useRef(kickstartCooldownKeys);
  kickstartCooldownKeysRef.current = kickstartCooldownKeys;

  const handleAutoSearch = useCallback(
    async (
      title: string,
      mediaType?: string | null,
      year?: number | null,
      ratingKey?: string | null,
      season?: number | null,
      episode?: number | null,
      keyId?: string,
      requestId?: number,
    ) => {
      if (!canRequest) return;
      const id = keyId || ratingKey || title;
      if (autoSearchingKeysRef.current[id] || kickstartCooldownKeysRef.current[id]) return;
      setAutoSearchingKeys((prev) => ({ ...prev, [id]: true }));
      dismissToast();
      try {
        const res = await api.autoSearch({
          title,
          media_type: mediaType ?? (season != null || episode != null ? "show" : "movie"),
          year: year ?? null,
          rating_key: ratingKey ?? null,
          season: season ?? null,
          episode: episode ?? null,
          search_now: true,
          request_id: requestId ?? null,
        });
        if (res.quota) {
          setQuota(res.quota);
        }
        if (res.ok || res.status === "success") {
          const isCreatedNew = Boolean(res.created_new || (!res.already_existed && res.action?.includes("added")));
          const actionLabel =
            res.command_name === "EpisodeSearch" || episode != null
              ? t("requests.actions.episodeSearch")
              : res.command_name === "SeasonSearch" || season != null
                ? t("requests.actions.seasonSearch")
                : (res.media_type ?? mediaType) === "movie" || res.command_name === "MoviesSearch"
                  ? t("requests.actions.movieSearch")
                  : t("requests.actions.seriesSearch");
          const reasonKey = res.reason_code ? `requests.reasons.${res.reason_code}` : null;
          const fallbackMsg = isCreatedNew
            ? t("requests.kickstartCreated")
            : t("requests.kickstartDispatched");
          const localizedMsg = resolveApiMessage(
            res.message_key,
            reasonKey,
            fallbackMsg,
            res.message,
          );
          const isMonitored = res.monitored !== false;

          if (!isMonitored || res.warning) {
            showToast({
              id: `${Date.now()}-${id}`,
              type: "error",
              title: t("requests.kickstartMonitorWarningTitle"),
              message: localizedMsg,
              actionLabel,
              monitored: isMonitored,
              diagnostic: res.diagnostic || res.warning || undefined,
            });
          } else {
            showToast({
              id: `${Date.now()}-${id}`,
              type: "success",
              title: isCreatedNew
                ? t("requests.kickstartCreatedTitle")
                : t("requests.kickstartExistingTitle"),
              message: localizedMsg,
              badge: isCreatedNew
                ? t("requests.createdNewBadge")
                : t("requests.existingBadge"),
              actionLabel,
              createdNew: isCreatedNew,
              monitored: true,
            });
          }
          haptic();
          startKickstartCooldown(id);
          activatePostKickstartFastPoll();
          void fetchMyRequests();
        } else if (
          res.blocked_by_limit ||
          res.status === "quota_exceeded" ||
          res.reason_code === "quota_exceeded"
        ) {
          showToast({
            id: `${Date.now()}-${id}`,
            type: "warning",
            title: t("requests.quotaBannerTitle"),
            message: resolveApiMessage(
              res.message_key,
              "requests.quotaBannerBody",
              t("requests.quotaBannerBody"),
              res.message,
            ),
          });
        } else if (res.status === "watchlist_only" || res.reason_code === "watchlist_only") {
          showToast({
            id: `${Date.now()}-${id}`,
            type: "info",
            title: t("requests.watchlistOnlyTitle"),
            message: resolveApiMessage(
              res.message_key,
              "requests.reasons.watchlist_only",
              t("requests.reasons.watchlist_only"),
              res.message,
            ),
          });
        } else {
          const code = res.error_code || res.reason_code || undefined;
          const localizedErr = resolveApiMessage(
            res.message_key,
            code ? `requests.errors.${code}` : null,
            t("requests.errors.auto_search_failed"),
            res.message,
          );
          showToast({
            id: `${Date.now()}-${id}`,
            type: "error",
            title: t("requests.kickstartFailedTitle"),
            message: t("requests.autoSearchFailed", { title, error: localizedErr }),
            diagnostic: code ? { code } : undefined,
          });
        }
      } catch (err: unknown) {
        const { message: error, diagnostic } = resolveRequestMutationError(
          err,
          t,
          t("requests.errors.auto_search_failed"),
        );

        showToast({
          id: `${Date.now()}-${id}`,
          type: "error",
          title: t("requests.kickstartFailedTitle"),
          message: t("requests.autoSearchFailed", { title, error }),
          diagnostic,
        });
      } finally {
        setAutoSearchingKeys((prev) => ({ ...prev, [id]: false }));
      }
    },
    [canRequest, t, resolveApiMessage, startKickstartCooldown, activatePostKickstartFastPoll, fetchMyRequests, showToast, dismissToast],
  );

  const handleCreateRequest = useCallback(
    async (candidate: RequestSearchCandidate) => {
      if (!canRequest) return;
      setRequestingKeys((prev) => ({ ...prev, [candidate.rating_key]: true }));
      dismissToast();
      try {
        const res = await api.createRequest({
          rating_key: candidate.rating_key,
          title: candidate.title,
          media_type: candidate.media_type,
          year: candidate.year,
          thumb: candidate.thumb,
        });
        if (res.quota) {
          setQuota(res.quota);
        }
        const isQuotaExceeded = Boolean(
          res.quota_exceeded || res.reason_code === "quota_exceeded",
        );
        const sessionOutcome: RequestedSessionOutcome = isQuotaExceeded
          ? "quota_exceeded"
          : res.reason_code === "already_available"
            ? "already_available"
            : "watchlist_submitted";
        setRequestedKeys((prev) => ({
          ...prev,
          [candidate.rating_key]: {
            title: candidate.title,
            media_type: candidate.media_type,
            year: candidate.year ?? null,
            outcome: sessionOutcome,
          },
        }));
        if (isQuotaExceeded) {
          showToast({
            id: `${Date.now()}-${candidate.rating_key}`,
            type: "warning",
            title: t("requests.requestQuotaTitle"),
            message: resolveApiMessage(
              res.message_key,
              "requests.reasons.quota_exceeded",
              t("requests.reasons.quota_exceeded"),
              res.message,
            ),
          });
        } else {
          const fallbackKey =
            res.reason_code === "already_available"
              ? "requests.reasons.already_available"
              : "requests.requestSuccess";
          const successMsg = resolveApiMessage(
            res.message_key,
            fallbackKey,
            t("requests.requestSuccess"),
            res.message,
          );
          showToast({
            id: `${Date.now()}-${candidate.rating_key}`,
            type: "success",
            title: t("requests.requestCreatedTitle"),
            message: successMsg,
            badge: t("requests.watchlistBadge"),
          });
        }
        void fetchMyRequests();
      } catch (err: unknown) {
        const { message, diagnostic } = resolveRequestMutationError(
          err,
          t,
          t("requests.failedToRequest"),
        );
        showToast({
          id: `${Date.now()}-${candidate.rating_key}`,
          type: "error",
          title: t("requests.requestFailedTitle"),
          message,
          diagnostic,
        });
      } finally {
        setRequestingKeys((prev) => ({ ...prev, [candidate.rating_key]: false }));
      }
    },
    [canRequest, t, resolveApiMessage, fetchMyRequests, showToast, dismissToast],
  );

  const handleConfirmCancel = async () => {
    if (!itemToCancel) return;
    const cancelledItem = itemToCancel;
    const cancelledId = cancelledItem.id;
    const cancelledTitle = cancelledItem.title;
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await api.cancelRequest(cancelledId);
      setItemToCancel(null);
      setRequestedKeys((prev) => clearMatchingRequestedKeys(prev, cancelledItem));
      retainedOlderRequestsRef.current = retainedOlderRequestsRef.current.filter(
        (r) => r.id !== cancelledId,
      );
      setRequests((prev) => prev.filter((r) => r.id !== cancelledId));
      if (res.partial_failure || res.warning) {
        const failedServices = Array.isArray(res.failed_services)
          ? res.failed_services.filter(Boolean).join(", ")
          : "";
        const adminDiagnostic = isAdmin
          ? failedServices || res.warning?.trim() || undefined
          : undefined;
        const cancelToastId = `cancel-${Date.now()}`;
        showToast({
          id: cancelToastId,
          type: "warning",
          title: t("requests.cancelPartialTitle"),
          message: isAdmin
            ? t("requests.cancelPartialWarningAdmin", { title: cancelledTitle })
            : t("requests.cancelPartialWarning", { title: cancelledTitle }),
          diagnostic: adminDiagnostic,
          action: isAdmin
            ? {
                label: t("requests.cancelPartialOpenDownloads"),
                onClick: () => {
                  dismissToast(cancelToastId);
                  navigate("/admin?tab=downloads");
                },
              }
            : {
                label: t("requests.cancelPartialReportAction"),
                onClick: () => {
                  dismissToast(cancelToastId);
                  openReportIssue({
                    initialSummary: t("requests.cancelPartialReportSummary", {
                      title: cancelledTitle,
                    }),
                    context: { title: cancelledTitle },
                  });
                },
              },
        });
      } else if (res.maintenance_services && res.maintenance_services.length > 0) {
        showToast({
          id: `cancel-${Date.now()}`,
          type: "info",
          title: t("requests.cancelMaintenanceTitle"),
          message: resolveApiMessage(
            res.message_key,
            "requests.cancelMaintenanceNote",
            t("requests.cancelMaintenanceNote"),
            res.message,
          ),
        });
      } else {
        showToast({
          id: `cancel-${Date.now()}`,
          type: "success",
          title: resolveApiMessage(
            res.message_key,
            "requests.cancelSuccess",
            t("requests.cancelSuccess"),
            res.message,
          ),
          message: cancelledTitle,
        });
      }
      void fetchMyRequests();
    } catch (err: unknown) {
      const { message } = resolveRequestMutationError(err, t, t("requests.failedToCancel"));
      setCancelError(message);
      if (
        err instanceof ApiError &&
        (err.errorCode === "request_already_completed" || err.errorCode === "request_not_found")
      ) {
        void fetchMyRequests(true);
      }
    } finally {
      setCancelling(false);
    }
  };

  const hasPendingWatchlistDeleteRef = useRef<() => boolean>(() => false);

  const commitWatchlistRemove = useCallback(
    async (
      payload: { ratingKey: string; title: string; toastId: string },
      options: { keepalive: boolean },
    ) => {
      const res = await api.removeWatchlistItem(payload.ratingKey, payload.title, {
        keepalive: options.keepalive,
      });
      if (options.keepalive || !mountedRef.current) return;
      if (res.quota !== undefined) {
        setQuota(res.quota ?? null);
      }
      const wlId = `wl-${payload.ratingKey}`;
      retainedOlderRequestsRef.current = retainedOlderRequestsRef.current.filter(
        (r) => r.id !== wlId,
      );
      setRequests((prev) => prev.filter((r) => r.id !== wlId));
      setRequestedKeys((prev) => {
        if (!(payload.ratingKey in prev)) return prev;
        const next = { ...prev };
        delete next[payload.ratingKey];
        return next;
      });
      void fetchMyRequests();
    },
    [fetchMyRequests],
  );

  const handleWatchlistCommitError = useCallback(
    (payload: { ratingKey: string; title: string; toastId: string }, err: unknown) => {
      if (hasPendingWatchlistDeleteRef.current()) return;
      const errorCode = err instanceof ApiError ? err.errorCode?.trim() || undefined : undefined;
      const errMsg =
        err instanceof RequestTimeoutError
          ? t("common.requestTimeout")
          : err instanceof NetworkError
            ? t("common.offline")
            : err instanceof ApiError && errorCode
              ? resolveApiErrorCodeMessage(
                  errorCode,
                  err.retryAfterSeconds,
                  t,
                  "requests.errors",
                  t("requests.watchlistRemoveFailed"),
                )
              : t("requests.watchlistRemoveFailed");
      showToast({
        id: `wl-rm-err-${Date.now()}-${payload.ratingKey}`,
        type: "error",
        title: t("common.error"),
        message: errMsg,
        diagnostic: errorCode
          ? { code: errorCode }
          : err instanceof ApiError
            ? { code: err.status }
            : undefined,
      });
    },
    [showToast, t],
  );

  const handleWatchlistFlush = useCallback(
    (toastId: string) => {
      dismissToast(toastId);
    },
    [dismissToast],
  );

  const handleWatchlistUndo = useCallback(
    (payload: { ratingKey: string; title: string; toastId: string }) => {
      dismissToast(payload.toastId);
    },
    [dismissToast],
  );

  const {
    hiddenKeys: hiddenWatchlistKeys,
    inFlightKeys: inFlightWatchlistKeys,
    schedule: scheduleWatchlistDelete,
    undo: undoWatchlistDelete,
    hasPending: hasPendingWatchlistDelete,
  } = useUndoableDelete<string, { ratingKey: string; title: string; toastId: string }>({
    scope: "watchlist",
    durationMs: UNDO_DELETE_DURATION_MS,
    commit: commitWatchlistRemove,
    onCommitError: handleWatchlistCommitError,
    onFlush: handleWatchlistFlush,
    onUndo: handleWatchlistUndo,
  });
  hasPendingWatchlistDeleteRef.current = hasPendingWatchlistDelete;

  const undoWatchlistRemove = useCallback(
    (ratingKey: string) => {
      undoWatchlistDelete(ratingKey);
    },
    [undoWatchlistDelete],
  );

  const handleRemoveWatchlist = useCallback(
    (item: RequestItemWithKey, explicitRatingKey?: string | null) => {
      const ratingKey =
        explicitRatingKey ||
        item.rating_key ||
        (item.id.startsWith("wl-") ? item.id.replace(/^wl-/, "") : "");
      if (!ratingKey) return;
      const toastId = `wl-rm-${Date.now()}-${ratingKey}`;
      if (!scheduleWatchlistDelete(ratingKey, { ratingKey, title: item.title, toastId }, toastId)) {
        return;
      }
      showToast({
        id: toastId,
        type: "info",
        title: t("requests.watchlistRemovedTitle"),
        message: t("requests.watchlistRemovedToast", { title: item.title }),
        durationMs: UNDO_DELETE_DURATION_MS,
        undoLabel: t("common.undo"),
        onUndo: () => undoWatchlistRemove(ratingKey),
      });
    },
    [scheduleWatchlistDelete, showToast, t, undoWatchlistRemove],
  );

  // Index watchlist rating_keys from `quota.watchlist_items` / `quota.pending_items`
  // by (media_type, normalized_title, year) so remakes and movie/show pairs never collide.
  const watchlistKeyIndex = useMemo(
    () => buildWatchlistKeyIndex(quota, hiddenWatchlistKeys),
    [quota, hiddenWatchlistKeys],
  );

  const resolveRatingKey = useCallback(
    (item: RequestItemWithKey): string | null =>
      resolveItemRatingKey(item, watchlistKeyIndex, hiddenWatchlistKeys),
    [watchlistKeyIndex, hiddenWatchlistKeys],
  );

  // Build unified Watchlist / Held list across `requests` + `quota.watchlist_items` / `pending_items`.
  const watchlistHeldItems = useMemo<RequestItemWithKey[]>(
    () => buildWatchlistHeldItems(requests, quota, watchlistKeyIndex, hiddenWatchlistKeys),
    [requests, quota, watchlistKeyIndex, hiddenWatchlistKeys],
  );

  // Pre-index user subtitle jobs by media type + normalized title for O(1) card badge lookups
  const subtitleIndex = useMemo(() => buildSubtitleIndex(mySubtitles), [mySubtitles]);

  // Filter hidden (pending or in-flight) watchlist items before computing tab counts and cards
  const visibleRequests = useMemo(
    () =>
      requests.filter(
        (r) =>
          !(
            r.id.startsWith("wl-") &&
            hiddenWatchlistKeys.has(r.id.replace(/^wl-/, "").trim())
          ),
      ),
    [requests, hiddenWatchlistKeys],
  );

  // Single-pass status counts and stuck list over `visibleRequests`
  const { countDownloading, countQueued, countCompleted, stuckRequests } = useMemo(() => {
    let downloading = 0;
    let queued = 0;
    let completed = 0;
    const stuck: UserRequestItem[] = [];
    for (const r of visibleRequests) {
      if (r.status === "downloading" || r.status === "importing") downloading++;
      else if (r.status === "queued") queued++;
      else if (r.status === "completed") completed++;
      else if (r.status === "stuck") stuck.push(r);
    }
    return {
      countDownloading: downloading,
      countQueued: queued,
      countCompleted: completed,
      stuckRequests: stuck,
    };
  }, [visibleRequests]);

  // Filter requests according to tab
  const filteredRequests = useMemo<RequestItemWithKey[]>(() => {
    if (activeTab === "watchlist") return watchlistHeldItems;
    if (activeTab === "all") return visibleRequests;
    if (activeTab === "stuck") return stuckRequests;
    return visibleRequests.filter((r) => {
      if (activeTab === "downloading") return r.status === "downloading" || r.status === "importing";
      if (activeTab === "queued") return r.status === "queued";
      if (activeTab === "completed") return r.status === "completed";
      return true;
    });
  }, [visibleRequests, watchlistHeldItems, activeTab, stuckRequests]);

  // A stuck request is the one thing on this page nobody can resolve by
  // waiting, so it gets its own tab and a summary the owner can act on.
  const stuckSummary = useMemo(
    () =>
      stuckRequests.length === 0
        ? ""
        : t("requests.stuckSummary", {
            titles: stuckRequests.map((r) => r.title).join(", "),
          }),
    [stuckRequests, t],
  );

  const effectiveRequestsDegraded = useMemo(
    () => excludeMaintenanceFromDegraded(requestsDegraded, requestsMaintenance),
    [requestsDegraded, requestsMaintenance],
  );
  const effectiveLeavingDegraded = useMemo(
    () => excludeMaintenanceFromDegraded(leavingDegraded, leavingMaintenance),
    [leavingDegraded, leavingMaintenance],
  );
  const hasRequestsDegraded = Object.keys(effectiveRequestsDegraded).length > 0;
  const hasRequestsMaintenance = requestsMaintenance.length > 0;
  const requestsEmptyState = resolveEmptyStatePrecedence({
    hasError: loadFailed,
    maintenance: requestsMaintenance,
    degraded: effectiveRequestsDegraded,
  });
  const hasRenderedItems = requests.length > 0 || filteredRequests.length > 0;
  const hasLeavingDegraded = Object.keys(effectiveLeavingDegraded).length > 0;
  const hasLeavingMaintenance = leavingMaintenance.length > 0;
  const requestsDegradedServices = useMemo(
    () => formatDegradedServices(effectiveRequestsDegraded, isAdmin, t),
    [effectiveRequestsDegraded, isAdmin, t],
  );
  const requestsMaintenanceServices = useMemo(
    () => formatServiceNames(requestsMaintenance, isAdmin, t),
    [requestsMaintenance, isAdmin, t],
  );
  const leavingMaintenanceServices = useMemo(
    () => formatServiceNames(leavingMaintenance, isAdmin, t),
    [leavingMaintenance, isAdmin, t],
  );
  const leavingDegradedServices = useMemo(
    () => formatDegradedServices(effectiveLeavingDegraded, isAdmin, t),
    [effectiveLeavingDegraded, isAdmin, t],
  );
  const requestsBanner = resolveStatusBanner({
    hasError: loadFailed,
    errorMessage: t("requests.loadFailed"),
    hasMaintenance: hasRequestsMaintenance,
    hasDegraded: hasRequestsDegraded,
    maintenanceServices: requestsMaintenanceServices,
    degradedServices: requestsDegradedServices,
    maintenanceMessage: t("requests.statusBanner.maintenance", {
      services: requestsMaintenanceServices,
    }),
    maintenanceSubmessage: t("requests.statusBanner.showingAvailable"),
    degradedMessage: t("requests.statusBanner.degraded", {
      services: requestsDegradedServices,
    }),
    degradedSubmessage: t("requests.statusBanner.showingAvailable"),
    mixedMessage: t("requests.statusBanner.mixed", {
      maintenance: requestsMaintenanceServices,
      degraded: requestsDegradedServices,
    }),
    mixedSubmessage: t("requests.statusBanner.showingAvailable"),
  });

  const tabs = useMemo<{ key: TabKey; label: string; count: number; live?: boolean }[]>(
    () => [
      { key: "all", label: t("requests.tabs.all"), count: visibleRequests.length },
      {
        key: "downloading",
        label: t("requests.tabs.downloading"),
        count: countDownloading,
        live: countDownloading > 0,
      },
      { key: "queued", label: t("requests.tabs.queued"), count: countQueued },
      { key: "watchlist", label: t("requests.tabs.watchlist"), count: watchlistHeldItems.length },
      { key: "completed", label: t("requests.tabs.completed"), count: countCompleted },
      ...(stuckRequests.length > 0
        ? [{ key: "stuck" as const, label: t("requests.tabs.stuck"), count: stuckRequests.length }]
        : []),
      ...(activeTab === "leaving" ||
      (leavingConfigured && (leavingItems.length > 0 ||
          hasLeavingMaintenance ||
          hasLeavingDegraded ||
          leavingLoadFailed))
        ? [{ key: "leaving" as const, label: t("requests.tabs.leaving"), count: leavingItems.length }]
        : []),
    ],
    [
      t,
      visibleRequests.length,
      countDownloading,
      countQueued,
      watchlistHeldItems.length,
      countCompleted,
      stuckRequests.length,
      leavingConfigured,
      leavingItems.length,
      hasLeavingMaintenance,
      hasLeavingDegraded,
      leavingLoadFailed,
      activeTab,
    ],
  );

  const searchActive = hasQuery;
  const canLoadOlderInTab = hasMore && activeTab !== "watchlist" && activeTab !== "leaving";

  // An empty account has nothing to filter; the pills would only be noise.
  const showFilters =
    !loading &&
    (visibleRequests.length > 0 ||
      watchlistHeldItems.length > 0 ||
      (leavingConfigured && (leavingItems.length > 0 ||
          hasLeavingMaintenance ||
          hasLeavingDegraded ||
          leavingLoadFailed)) ||
      activeTab !== "all");

  const hasQuotaLimits = quotaHasLimits(quota);
  const mobileAlertSkeletonVariant =
    loading && !hasQuotaLimits ? resolveMobileAlertSkeletonVariant(alertHint, activeTab) : null;

  const askAssistantForRequest = useCallback(
    (item: UserRequestItem) => {
      const prompt = item.held_reason
        ? t("requests.askAssistantHeldPrompt", { title: item.title })
        : item.status === "stuck"
          ? t("requests.askAssistantStuckPrompt", { title: item.title })
          : t("requests.askAssistantQueuedPrompt", { title: item.title });
      navigate("/", { state: { prompt } });
    },
    [t, navigate],
  );

  const handleCardSearchNow = useCallback(
    (item: RequestItemWithKey, rk: string | null) => {
      void handleAutoSearch(
        item.title,
        item.media_type,
        item.year,
        rk,
        item.season,
        item.episode,
        item.id,
        item.audit_id ? Number(item.audit_id) : (Number(item.id) || undefined),
      );
    },
    [handleAutoSearch],
  );

  const handleCardRemoveWatchlist = useCallback(
    (item: RequestItemWithKey, rk: string) => {
      void handleRemoveWatchlist(item, rk);
    },
    [handleRemoveWatchlist],
  );

  const [actionsTarget, setActionsTarget] = useState<RequestItemWithKey | null>(null);
  // Kept apart from the target so the sheet keeps its rows while it slides out.
  const [actionsOpen, setActionsOpen] = useState(false);

  const handleOpenCardActions = useCallback((item: RequestItemWithKey) => {
    setActionsTarget(item);
    setActionsOpen(true);
  }, []);
  const closeCardActions = useCallback(() => setActionsOpen(false), []);

  const handleCardCancel = useCallback((item: RequestItemWithKey) => {
    setItemToCancel(item);
  }, []);

  const showMobileStuck =
    !loading &&
    filteredRequests.length > 0 &&
    activeTab !== "completed" &&
    activeTab !== "watchlist" &&
    stuckRequests.length > 0;
  const showQuotaAlerts = hasQuotaLimits && Boolean(quota);
  const shouldRenderQuotaAlerts =
    activeTab !== "leaving" && (showQuotaAlerts || showMobileStuck);
  const quotaAlertsFallbackVariant = resolveQuotaAlertsFallbackVariant(
    showMobileStuck,
    showQuotaAlerts,
    Boolean(quota?.any_exceeded),
  );

  useEffect(() => {
    if (activeTab === "leaving") {
      prefetchLeavingSoonTab();
    }
  }, [activeTab]);

  useEffect(() => {
    if (shouldRenderQuotaAlerts) {
      prefetchQuotaAlerts();
    }
  }, [shouldRenderQuotaAlerts]);

  const activeSheetItem = useMemo(() => {
    if (!actionsTarget) return null;
    return (
      visibleRequests.find((r) => r.id === actionsTarget.id) ??
      watchlistHeldItems.find((r) => r.id === actionsTarget.id) ??
      actionsTarget
    );
  }, [actionsTarget, visibleRequests, watchlistHeldItems]);

  const activeSheetRatingKey = activeSheetItem ? resolveRatingKey(activeSheetItem) : null;
  const activeSheetRemovingWatchlist = Boolean(
    activeSheetRatingKey && inFlightWatchlistKeys.has(activeSheetRatingKey),
  );
  const activeSheetSubBadge = activeSheetItem
    ? matchSubtitleStatusForCard(activeSheetItem, subtitleIndex)
    : null;
  const activeSheetIsCompleted = activeSheetItem?.status === "completed";
  const activeSheetIsCancelled = activeSheetItem?.status === "cancelled";
  const activeSheetShowPlexLink = Boolean(
    activeSheetItem?.plex_url &&
      (activeSheetIsCompleted || activeSheetItem.has_file === true) &&
      !activeSheetIsCancelled,
  );
  const activeSheetShowSubtitlesAction = Boolean(
    activeSheetItem &&
      subtitlesConfigured &&
      (activeSheetIsCompleted || activeSheetItem.has_file === true) &&
      !activeSheetIsCancelled,
  );
  const activeSheetShowRemoveWatchlist = Boolean(activeSheetIsCompleted && activeSheetRatingKey);
  const activeSheetShowCancel = Boolean(
    activeSheetItem && !activeSheetIsCompleted && !activeSheetIsCancelled,
  );
  const activeSheetSubtitlesDeepLink = activeSheetItem
    ? `/subtitles?title=${encodeURIComponent(activeSheetItem.title)}&type=${encodeURIComponent(
        activeSheetItem.media_type === "movie" ? "movie" : "show",
      )}${activeSheetItem.year != null ? `&year=${activeSheetItem.year}` : ""}`
    : "/subtitles";

  return (
    <div className="pb-tabbar" data-no-tab-swipe={searchActive ? "" : undefined}>
      <PullToRefresh onRefresh={() => refreshAll(true)} />
      <NavBar
        title={t("requests.title")}
        large
        trailing={
          <BarButton
            label={t("requests.refresh")}
            busy={refreshing}
            onClick={() => void handleManualRefresh()}
          >
            <RefreshIcon className={`h-5 w-5 ${refreshing ? "animate-spin text-accent-text" : ""}`} />
          </BarButton>
        }
      >
        <DebouncedSearchInput
          ref={searchInputRef}
          searching={searching}
          offline={offline}
          debounceMs={350}
          placeholder={offline ? t("requests.offlinePlaceholder") : t("requests.searchPlaceholder")}
          clearLabel={t("requests.clearSearch")}
          className="mt-3"
          onHasQueryChange={handleHasQueryChange}
          onCommitQuery={handleCommitQuery}
          onClear={handleClearSearch}
          onPrefetch={prefetchDiscoverSearch}
        />
      </NavBar>

      <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
        {requestsDisabled && (
          <div
            role="status"
            className="mb-4 flex items-start gap-3 rounded-card bg-warning/[0.1] p-3.5 ring-1 ring-inset ring-warning/25 animate-fade-down sm:p-4"
          >
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <p className="text-subhead font-semibold leading-snug text-warning">
                {t("requests.disabledBannerTitle")}
              </p>
              <p className="mt-1 text-footnote leading-relaxed text-label-2">
                {t("requests.disabledBannerBody")}
              </p>
            </div>
          </div>
        )}
        {searchActive && (
          offline ? (
            <section className="animate-fade-in">
              <EmptyState
                framed
                icon={<SearchIcon className="h-7 w-7" />}
                title={t("requests.offlineSearchTitle")}
                blurb={t("requests.offlineSearchBlurb")}
                action={
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="btn btn-gray"
                  >
                    {t("requests.clearSearch")}
                  </button>
                }
              />
            </section>
          ) : (
          <ChunkErrorBoundary
            resetKey="discover"
            title={t("requests.searchFailed")}
            onRetry={LazyDiscoverSearchSection.reset}
          >
            <Suspense fallback={<SearchRowsSkeleton count={4} />}>
              <LazyDiscoverSearchSection
                searchType={searchType}
                onSearchTypeChange={setSearchType}
                searching={searching}
                hasSearched={hasSearched}
                searchError={searchError}
                searchMaintenance={searchMaintenance}
                committedQuery={committedQuery}
                candidates={candidates}
                visibleRequests={visibleRequests}
                watchlistHeldItems={watchlistHeldItems}
                requestingKeys={requestingKeys}
                requestedKeys={requestedKeys}
                hiddenWatchlistKeys={hiddenWatchlistKeys}
                onRetrySearch={() => setSearchNonce((n) => n + 1)}
                onClearSearch={handleClearSearch}
                onRequest={handleCreateRequest}
                canRequest={canRequest}
              />
            </Suspense>
          </ChunkErrorBoundary>
          )
        )}
        <div hidden={searchActive}>
            {/* Filters */}
            {loading ? (
              <FilterStripSkeleton />
            ) : showFilters ? (
              <ScrollFadeStrip scrollClassName="pb-1">
                {tabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    aria-pressed={activeTab === tab.key}
                    onMouseEnter={tab.key === "leaving" ? prefetchLeavingSoonTab : undefined}
                    onFocus={tab.key === "leaving" ? prefetchLeavingSoonTab : undefined}
                    onClick={() => selectTab(tab.key)}
                    className="pill"
                  >
                    {tab.live && !offline && (
                      <span
                        aria-hidden="true"
                        className="dot-live h-2 w-2 rounded-full bg-accent"
                      />
                    )}
                    <span>{tab.label}</span>
                    <span
                      className={`tabular-nums font-normal ${
                        activeTab === tab.key ? "" : "text-label-3"
                      }`}
                    >
                      {tab.count}
                    </span>
                  </button>
                ))}
              </ScrollFadeStrip>
            ) : null}

            <div className="mt-4 sm:mt-5">
              {mobileAlertSkeletonVariant && (
                <MobileAlertStripSkeleton variant={mobileAlertSkeletonVariant} />
              )}
              {shouldRenderQuotaAlerts && (
                <ChunkErrorBoundary
                  resetKey="quota-alerts"
                  title={t("requests.loadFailed")}
                  onRetry={LazyQuotaAlerts.reset}
                >
                  <Suspense fallback={<MobileAlertStripSkeleton variant={quotaAlertsFallbackVariant} />}>
                    <LazyQuotaAlerts
                      quota={quota}
                      showQuota={showQuotaAlerts}
                      stuckCount={stuckRequests.length}
                      stuckSummary={stuckSummary}
                      showStuck={showMobileStuck}
                      lang={lang}
                      offline={offline}
                    />
                  </Suspense>
                </ChunkErrorBoundary>
              )}
              {activeTab === "leaving" ? (
                <ChunkErrorBoundary
                  resetKey="leaving"
                  title={t("requests.leavingLoadFailed")}
                  onRetry={LazyLeavingSoonTab.reset}
                >
                  <Suspense fallback={<LeavingSoonCardSkeleton />}>
                    <LazyLeavingSoonTab
                      loading={leavingLoading}
                      items={leavingItems}
                      loadFailed={leavingLoadFailed}
                      offline={offline}
                      maintenanceServices={hasLeavingMaintenance ? leavingMaintenanceServices : null}
                      degradedServices={hasLeavingDegraded ? leavingDegradedServices : null}
                      hasDegraded={hasLeavingDegraded}
                      retrying={leavingRetrying}
                      rescuingIds={rescuingIds}
                      snapshotSavedAt={offline ? leavingSnapshotAt : null}
                      onRetry={() => void fetchLeavingSoon(true)}
                      onRescue={handleRescue}
                      onShowAll={() => selectTab("all")}
                    />
                  </Suspense>
                </ChunkErrorBoundary>
              ) : loading ? (
                <RequestCardSkeleton variant="compact" />
              ) : (
                <>
                  {!offline && hasRenderedItems && requestsBanner && (
                    <ServiceStatusNotice
                      kind={requestsBanner.kind}
                      variant="banner"
                      message={requestsBanner.message}
                      submessage={requestsBanner.submessage}
                      retrying={requestsRetrying}
                      onRetry={() => {
                        if (requestsRetrying) return;
                        setRequestsRetrying(true);
                        void fetchMyRequests(true).finally(() => setRequestsRetrying(false));
                      }}
                      className="mb-4"
                    />
                  )}
                  {filteredRequests.length > 0 ? (
                    <>
                      {offline && (
                        <SnapshotFreshnessNotice
                          savedAt={requestsSnapshotAt}
                          className="mb-3 px-0.5"
                        />
                      )}
                      {activeTab !== "completed" && activeTab !== "watchlist" && (
                        <div className="hidden sm:block">
                          <StuckBanner count={stuckRequests.length} summary={stuckSummary} />
                        </div>
                      )}
                      {activeTab === "watchlist" && (
                        <p className="mb-3 text-subhead text-label-2">{t("requests.watchlistTabBlurb")}</p>
                      )}
                      {/* After the stuck warning: that one needs acting on, this
                          one is only an offer. */}
                      {requests.some((r) => ["downloading", "importing", "queued", "stuck"].includes(r.status)) && (
                        <ChunkErrorBoundary variant="silent" onRetry={NotifyPrompt.reset}>
                          <Suspense fallback={null}>
                            <NotifyPrompt variant="requests" show />
                          </Suspense>
                        </ChunkErrorBoundary>
                      )}
                      <div key={activeTab} className="grid grid-cols-1 gap-3 md:grid-cols-2 animate-tab-content-in">
                        {filteredRequests.map((item) => {
                          const rk = resolveRatingKey(item);
                          const subBadge = matchSubtitleStatusForCard(item, subtitleIndex);
                          return (
                            <RequestCard
                              key={item.id}
                              item={item}
                              ratingKey={rk}
                              lang={lang}
                              offline={offline}
                              canRequest={canRequest}
                              searchingNow={Boolean(autoSearchingKeys[item.id])}
                              kickstartCooldown={Boolean(kickstartCooldownKeys[item.id])}
                              removingWatchlist={Boolean(rk && inFlightWatchlistKeys.has(rk))}
                              subtitlesConfigured={subtitlesConfigured}
                              subBadge={subBadge}
                              onSearchNow={handleCardSearchNow}
                              onRemoveWatchlist={handleCardRemoveWatchlist}
                              onAskAssistant={askAssistantForRequest}
                              onCancel={handleCardCancel}
                              actionsOpen={actionsOpen && actionsTarget?.id === item.id}
                              onOpenActions={handleOpenCardActions}
                            />
                          );
                        })}
                      </div>
                      {canLoadOlderInTab && (
                        <div className="mt-4 flex flex-col items-center gap-2">
                          {offline && (
                            <span id={loadOlderOfflineGuard.hintId} className="sr-only">
                              {loadOlderOfflineGuard.hintText}
                            </span>
                          )}
                          {loadMoreError && (
                            <p role="alert" className="text-footnote text-warning">
                              {t("requests.loadOlderFailed")}
                            </p>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleLoadOlder()}
                            {...loadOlderOfflineGuard.getActionProps(loadingMore)}
                            className="btn btn-gray min-w-[min(200px,100%)]"
                          >
                            {loadingMore ? (
                              <span className="inline-flex items-center gap-2">
                                <Spinner className="h-4 w-4" />
                                {t("requests.loadingOlder")}
                              </span>
                            ) : (
                              t("requests.loadOlder")
                            )}
                          </button>
                        </div>
                      )}
                    </>
                  ) : !offline && requests.length === 0 && requestsEmptyState === "error" ? (
                    /* A failed load is not an empty list — say which one it is. */
                    <EmptyState
                      tone="amber"
                      role="alert"
                      icon={<AlertIcon className="h-7 w-7" />}
                      title={t("requests.loadFailed")}
                      blurb={t("requests.loadFailedBlurb")}
                      action={
                        <button
                          type="button"
                          onClick={() => void fetchMyRequests(true)}
                          className="btn btn-gray"
                        >
                          {t("common.retry")}
                        </button>
                      }
                    />
                  ) : !offline && requests.length === 0 && requestsEmptyState === "maintenance" ? (
                    <ServiceStatusNotice
                      kind="maintenance"
                      variant="empty"
                      framed={false}
                      title={t("requests.maintenanceTitle")}
                      message={t("requests.maintenanceWarning", {
                        services: requestsMaintenanceServices,
                      })}
                      onRetry={() => void fetchMyRequests(true)}
                    />
                  ) : !offline && requests.length === 0 && requestsEmptyState === "degraded" ? (
                    <ServiceStatusNotice
                      kind="degraded"
                      variant="empty"
                      framed={false}
                      title={t("requests.degradedTitle")}
                      message={t("requests.degradedWarning", {
                        services: requestsDegradedServices,
                      })}
                      onRetry={() => void fetchMyRequests(true)}
                    />
                  ) : offline && requests.length === 0 ? (
                    <EmptyState
                      title={t("requests.offlineEmptyTitle")}
                      blurb={t("requests.offlineEmptyBlurb")}
                      icon={<BookmarkIcon className="h-7 w-7" />}
                    />
                  ) : (
                    <EmptyState
                      icon={<BookmarkIcon className="h-7 w-7" />}
                      title={
                        activeTab === "all"
                          ? t("requests.emptyAll")
                          : activeTab === "downloading"
                            ? t("requests.emptyDownloading")
                            : activeTab === "queued"
                              ? t("requests.emptyQueued")
                              : activeTab === "watchlist"
                                ? t("requests.emptyWatchlist")
                                : activeTab === "stuck"
                                  ? t("requests.emptyStuck")
                                  : t("requests.emptyCompleted")
                      }
                      blurb={
                        canLoadOlderInTab && activeTab !== "all"
                          ? t("requests.emptyFilteredHasMoreBlurb")
                          : activeTab === "all"
                            ? t("requests.emptyAllBlurb")
                            : activeTab === "downloading"
                              ? t("requests.emptyDownloadingBlurb")
                              : activeTab === "queued"
                                ? t("requests.emptyQueuedBlurb")
                                : activeTab === "watchlist"
                                  ? t("requests.emptyWatchlistBlurb")
                                  : activeTab === "stuck"
                                    ? t("requests.emptyStuckBlurb")
                                    : t("requests.emptyCompletedBlurb")
                      }
                      action={
                        canLoadOlderInTab ? (
                          <div className="flex flex-col items-center gap-2.5">
                            {offline && (
                              <span id={loadOlderOfflineGuard.hintId} className="sr-only">
                                {loadOlderOfflineGuard.hintText}
                              </span>
                            )}
                            {loadMoreError && (
                              <p role="alert" className="text-footnote text-warning">
                                {t("requests.loadOlderFailed")}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center justify-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleLoadOlder()}
                                {...loadOlderOfflineGuard.getActionProps(loadingMore)}
                                className="btn btn-filled min-w-[min(200px,100%)]"
                              >
                                {loadingMore ? (
                                  <span className="inline-flex items-center gap-2">
                                    <Spinner className="h-4 w-4" />
                                    {t("requests.loadingOlder")}
                                  </span>
                                ) : (
                                  t("requests.loadOlder")
                                )}
                              </button>
                              {activeTab !== "all" ? (
                                <button
                                  type="button"
                                  onClick={() => selectTab("all")}
                                  className="btn btn-gray"
                                >
                                  {t("requests.tabs.all")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => searchInputRef.current?.focus()}
                                  className="btn btn-gray"
                                >
                                  <SearchIcon className="h-[18px] w-[18px]" />
                                  <span>{t("requests.searchBtn")}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        ) : activeTab !== "all" ? (
                          <button
                            type="button"
                            onClick={() => selectTab("all")}
                            className="btn btn-gray"
                          >
                            {t("requests.tabs.all")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => searchInputRef.current?.focus()}
                            className="btn btn-filled"
                          >
                            <SearchIcon className="h-[18px] w-[18px]" />
                            <span>{t("requests.searchBtn")}</span>
                          </button>
                        )
                      }
                    />
                  )}
                </>
              )}
            </div>
        </div>
      </div>

      {actionsTarget !== null && (
        <LazySheetSlot
          chunk={Sheet}
          open={actionsOpen}
          onClose={closeCardActions}
        >
          <Sheet
            open={actionsOpen}
            onClose={closeCardActions}
            title={
              activeSheetItem
                ? t("common.actionsSheetTitle", { title: activeSheetItem.title })
                : undefined
            }
          >
            {activeSheetItem && (
              <div className="flex flex-col gap-2.5 pt-1">
                {activeSheetShowPlexLink && (
                  <a
                    href={activeSheetItem.plex_url!}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={closeCardActions}
                    className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    <PlayIcon className="h-4 w-4 shrink-0 fill-current text-label-2" />
                    <span className="flex-1">{t("requests.watchOnPlex")}</span>
                    <ExternalLinkIcon className="h-4 w-4 shrink-0 text-label-3" />
                  </a>
                )}
                {activeSheetShowSubtitlesAction && (
                  <Link
                    to={activeSheetSubtitlesDeepLink}
                    onClick={closeCardActions}
                    className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    <SubtitlesIcon className="h-4 w-4 shrink-0 text-label-2" />
                    <span>
                      {activeSheetSubBadge != null
                        ? t("requests.openSubtitles")
                        : t("requests.requestSubtitles")}
                    </span>
                  </Link>
                )}
                {offline && (activeSheetShowRemoveWatchlist || activeSheetShowCancel) && (
                  <p id={sheetOfflineGuard.hintId} className="px-1 text-footnote text-label-2">
                    {sheetOfflineGuard.hintText}
                  </p>
                )}
                {activeSheetShowRemoveWatchlist ? (
                  <button
                    type="button"
                    {...sheetOfflineGuard.getActionProps(activeSheetRemovingWatchlist)}
                    onClick={() => {
                      const target = activeSheetItem;
                      const rk = activeSheetRatingKey;
                      closeCardActions();
                      if (rk) handleCardRemoveWatchlist(target, rk);
                    }}
                    className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    {activeSheetRemovingWatchlist ? (
                      <Spinner className="h-4 w-4 shrink-0" />
                    ) : (
                      <TrashIcon className="h-4 w-4 shrink-0" />
                    )}
                    <span>{t("requests.removeFromWatchlist")}</span>
                  </button>
                ) : activeSheetShowCancel ? (
                  <button
                    type="button"
                    {...sheetOfflineGuard.getActionProps()}
                    onClick={() => {
                      const target = activeSheetItem;
                      closeCardActions();
                      handleCardCancel(target);
                    }}
                    className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    <XIcon className="h-4 w-4 shrink-0" />
                    <span>{t("requests.cancelRequest")}</span>
                  </button>
                ) : null}
              </div>
            )}
          </Sheet>
        </LazySheetSlot>
      )}

      {(hasOpenedCancel || itemToCancel !== null) && (
        <LazySheetSlot
          chunk={ConfirmSheet}
          open={itemToCancel !== null}
          onClose={() => {
            setItemToCancel(null);
            setCancelError(null);
          }}
        >
          <ConfirmSheet
            open={itemToCancel !== null}
            onClose={() => {
              setItemToCancel(null);
              setCancelError(null);
            }}
            title={t("requests.cancelConfirmTitle")}
            message={
              itemToCancel ? t("requests.cancelConfirmBlurb", { title: itemToCancel.title }) : undefined
            }
            confirmLabel={t("requests.confirmCancel")}
            cancelLabel={t("requests.keepRequest")}
            busy={cancelling}
            error={cancelError}
            onConfirm={() => void handleConfirmCancel()}
          />
        </LazySheetSlot>
      )}
    </div>
  );
}

const STATUS_TAG: Record<UserRequestItem["status"], string> = {
  stuck: "tag-amber",
  downloading: "tag-orange",
  importing: "tag-blue",
  completed: "tag-green",
  queued: "tag-gray",
  cancelled: "tag-red",
};

export const RequestCard = memo(function RequestCard({
  item,
  ratingKey,
  lang,
  offline = false,
  canRequest = true,
  searchingNow,
  kickstartCooldown,
  removingWatchlist,
  subtitlesConfigured,
  subBadge,
  onSearchNow,
  onRemoveWatchlist,
  onAskAssistant,
  onCancel,
  actionsOpen = false,
  onOpenActions,
}: {
  item: RequestItemWithKey;
  ratingKey: string | null;
  lang: "el" | "en";
  offline?: boolean;
  canRequest?: boolean;
  searchingNow: boolean;
  kickstartCooldown: boolean;
  removingWatchlist: boolean;
  subtitlesConfigured: boolean;
  subBadge: CardSubtitleState | null;
  onSearchNow: (item: RequestItemWithKey, ratingKey: string | null) => void;
  onRemoveWatchlist: (item: RequestItemWithKey, ratingKey: string) => void;
  onAskAssistant: (item: RequestItemWithKey) => void;
  onCancel: (item: RequestItemWithKey) => void;
  actionsOpen?: boolean;
  onOpenActions?: (item: RequestItemWithKey) => void;
}) {
  const { t } = useTranslation();
  const { openReportIssue } = useReportIssue();
  const { owner_name: owner } = useAppConfig();
  const offlineGuard = useOfflineActionGuard({ offline });
  const isDownloading = item.status === "downloading";
  const isImporting = item.status === "importing";
  const downloadPresentation = isDownloading
    ? resolveDownloadPresentation(
        {
          progress: item.progress,
          speed: item.download_speed as string | number | null | undefined,
          state: item.status,
          stuck: false,
        },
        t,
        {
          activeBadgeLabel: t("requests.status.downloading"),
          minActiveProgress: 2,
        },
      )
    : null;
  const isIdle = Boolean(downloadPresentation?.isIdle);
  const isActivelyDownloading = Boolean(downloadPresentation?.hasActiveGlow);
  const isCompleted = item.status === "completed";
  const isCancelled = item.status === "cancelled";
  const isStuck = item.status === "stuck";
  const isQueued = item.status === "queued";
  const showUnmonitoredNote = item.monitored === false && !isCompleted && !isCancelled;
  const eta = humanEtaLabel(item.eta, lang);
  const activeSpeed = getActiveDownloadSpeed(item.download_speed);
  const progress = Math.max(0, Math.min(100, Number(item.progress || 0)));
  const showSyncingHint = !offline && isQueued && !item.in_library && !item.held_reason;
  const showSubtitlesAction =
    subtitlesConfigured && (isCompleted || item.has_file === true) && !isCancelled;
  const showPlexLink = Boolean(
    item.plex_url && (isCompleted || item.has_file === true) && !isCancelled,
  );
  const showAskAssistant = Boolean(item.held_reason) || isQueued;
  const showRemoveWatchlist = Boolean(isCompleted && ratingKey);
  const showCancel = !isCompleted && !isCancelled;
  const needsOwner = Boolean(item.needs_owner);
  const canSearchNow = canRequest && canKickstart(item);
  const stuckSummary = t("requests.stuckCardSummary", { title: item.title });
  const hasStuckOverflow =
    showCancel ||
    showRemoveWatchlist ||
    showSubtitlesAction ||
    showPlexLink;
  const hasStuckActions = needsOwner || canSearchNow || hasStuckOverflow;

  const subtitlesDeepLink = `/subtitles?title=${encodeURIComponent(item.title)}&type=${encodeURIComponent(
    item.media_type === "movie" ? "movie" : "show",
  )}${item.year != null ? `&year=${item.year}` : ""}`;

  const hasActions =
    canSearchNow ||
    showSyncingHint ||
    showCancel ||
    showRemoveWatchlist ||
    showSubtitlesAction ||
    showPlexLink ||
    showAskAssistant;

  return (
    <article
      className={`card-interactive group flex flex-col rounded-card bg-surface p-4 ${
        isStuck
          ? "ring-1 ring-inset ring-warning/25"
          : isActivelyDownloading && !offline
            ? "ring-1 ring-inset ring-accent/25"
            : isImporting && !offline
              ? "ring-1 ring-inset ring-info/25"
              : ""
      }`}
    >
      <div className="flex gap-3.5">
        <Poster
          src={item.poster ?? item.thumb}
          alt={item.title}
          className="h-24 w-16 rounded-[10px] transition-transform duration-300 ease-smooth group-hover:scale-[1.03]"
        />

        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-body font-semibold text-label" title={item.title}>
            {item.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              item.year,
              item.season != null
                ? item.episode != null
                  ? `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`
                  : `${t("requests.season")} ${item.season}`
                : null,
              item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span
              className={`tag ${
                downloadPresentation
                  ? downloadPresentation.badgeClass
                  : (STATUS_TAG[item.status] ?? "tag-gray")
              }`}
            >
              {isActivelyDownloading && !offline && (
                <span
                  aria-hidden="true"
                  className="dot-live h-1.5 w-1.5 rounded-full bg-current"
                />
              )}
              {downloadPresentation
                ? downloadPresentation.badgeLabel
                : t(`requests.status.${item.status}`)}
            </span>
            {subBadge === "in_progress" && (
              <span className="tag tag-orange">
                {!offline && (
                  <span
                    aria-hidden="true"
                    className="dot-live h-1.5 w-1.5 rounded-full bg-current"
                  />
                )}
                {t("requests.subtitlesInProgressBadge")}
              </span>
            )}
            {subBadge === "available" && (
              <span className="tag tag-green">{t("requests.subtitlesReadyBadge")}</span>
            )}
            {showUnmonitoredNote && (
              <span className="tag tag-gray">{t("requests.unmonitored")}</span>
            )}
            {item.held_reason && (
              <span className="tag tag-amber">
                {item.held_reason === "pending_approval"
                  ? t("requests.heldPendingApprovalTag")
                  : t("requests.heldTag")}
              </span>
            )}
            {item.created_at && (
              <span className="ml-1 text-footnote text-label-3">
                {formatRequestDate(item.created_at, lang)}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Live download progress */}
      {isDownloading && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between gap-3 text-footnote">
            <span className="min-w-0 break-words leading-snug text-label-2">
              {offline
                ? t("requests.lastKnownProgress")
                : isIdle
                  ? downloadPresentation?.sublineFallback
                  : eta
                    ? t("now.timeLeft", { time: eta })
                    : t("requests.status.downloading")}
              {!offline && activeSpeed && (
                <span className="tabular-nums text-label-3"> · {activeSpeed}</span>
              )}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-label">
              {Math.round(progress)}%
            </span>
          </div>
          <AnimatedProgress
            value={downloadPresentation?.progress ?? 0}
            active={isActivelyDownloading && !offline}
            className="mt-1.5"
            toneClass="bg-accent"
            ariaLabel={t("chat.widgets.progressLabel", { title: item.title })}
          />
        </div>
      )}

      {/* Library import progress */}
      {isImporting && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between gap-3 text-footnote">
            <span className="min-w-0 break-words leading-snug text-label-2">
              {t("requests.importingToLibrary")}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-info">
              100%
            </span>
          </div>
          <AnimatedProgress
            value={100}
            active={false}
            className="mt-1.5"
            toneClass="bg-info"
            ariaLabel={t("chat.widgets.progressLabel", { title: item.title })}
          />
        </div>
      )}

      {/* Partial progress retained on stuck downloads */}
      {isStuck && progress > 0 && (
        <div className="mt-4">
          <div className="flex items-baseline justify-between gap-3 text-footnote">
            <span className="min-w-0 break-words leading-snug text-warning">
              {t("requests.stoppedAt", { progress: Math.round(progress) })}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-warning">
              {Math.round(progress)}%
            </span>
          </div>
          <AnimatedProgress
            value={progress}
            active={false}
            className="mt-1.5"
            toneClass="bg-warning"
            ariaLabel={`${item.title} — ${t("requests.stoppedAt", { progress: Math.round(progress) })}`}
          />
        </div>
      )}

      {showUnmonitoredNote && (
        <div className="mt-3 rounded-[14px] bg-fill px-3 py-2.5 ring-1 ring-inset ring-white/[0.06]">
          <p className="text-footnote text-label-2">{t("requests.unmonitoredNote")}</p>
        </div>
      )}

      {item.held_reason && (
        <div className="mt-3 flex items-start gap-2.5 rounded-[14px] bg-warning/[0.1] p-3 ring-1 ring-inset ring-warning/20">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <p className="text-footnote text-label-2">
            {t(`requests.heldReason.${item.held_reason}`, {
              defaultValue: t("requests.heldReason.pending_approval"),
            })}
          </p>
        </div>
      )}

      {isStuck && (
        <>
          <StuckReasonBlock
            reason={item.stuck_reason}
            message={item.stuck_message}
            stuckForSeconds={item.stuck_for_seconds}
            detail={item.stuck_detail}
            lang={lang}
            summary={stuckSummary}
            hideActions
          />
          {hasStuckActions && (
            <div className="mt-4 space-y-2 border-t border-sep pt-3">
              {offline && (needsOwner || canSearchNow) && (
                <p id={offlineGuard.hintId} className="text-footnote text-label-2">
                  {offlineGuard.hintText}
                </p>
              )}
              <div className="flex flex-wrap items-stretch gap-2">
                {needsOwner && (
                  <button
                    type="button"
                    {...offlineGuard.getActionProps()}
                    onClick={() => openReportIssue({ initialSummary: stuckSummary })}
                    className="btn btn-filled btn-wrap min-w-[180px] flex-1 px-4"
                  >
                    <SendIcon className="h-4 w-4 shrink-0" />
                    <span>{t("status.stuck.reportInApp", { owner })}</span>
                  </button>
                )}
                {!needsOwner && canSearchNow && (
                  <button
                    type="button"
                    {...offlineGuard.getActionProps(searchingNow || kickstartCooldown)}
                    onClick={() => onSearchNow(item, ratingKey)}
                    aria-label={`${t("requests.searchNow")} — ${item.title}`}
                    className="btn btn-filled btn-wrap min-w-[180px] flex-1 px-4"
                  >
                    {searchingNow ? (
                      <Spinner className="h-4 w-4 shrink-0" />
                    ) : kickstartCooldown ? (
                      <CheckIcon className="h-4 w-4 shrink-0 animate-pop-in" />
                    ) : (
                      <SearchIcon className="h-4 w-4 shrink-0" />
                    )}
                    <span>
                      {kickstartCooldown ? t("requests.searchDispatched") : t("requests.searchNow")}
                    </span>
                  </button>
                )}
                {hasStuckOverflow && (
                  <button
                    type="button"
                    onClick={() => onOpenActions?.(item)}
                    aria-haspopup="dialog"
                    aria-expanded={actionsOpen}
                    aria-label={`${t("common.moreActions")} — ${item.title}`}
                    className="btn btn-gray btn-wrap flex-1 px-4 sm:flex-none"
                  >
                    <MoreHorizontalIcon className="h-4 w-4 shrink-0" />
                    <span>{t("common.moreActions")}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {!isStuck && hasActions && (
        <div className="mt-3 space-y-2 border-t border-sep pt-3">
          {offline && (canSearchNow || showAskAssistant || showRemoveWatchlist || showCancel) && (
            <p id={offlineGuard.hintId} className="text-footnote text-label-2">
              {offlineGuard.hintText}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {showPlexLink && (
                <a
                  href={item.plex_url!}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${t("requests.watchOnPlex")} — ${item.title}`}
                  className="btn btn-sm btn-filled btn-wrap gap-1.5"
                >
                  <PlayIcon className="h-3.5 w-3.5 shrink-0 fill-current" />
                  <span>{t("requests.watchOnPlex")}</span>
                  <ExternalLinkIcon className="h-3.5 w-3.5 shrink-0 opacity-80" />
                </a>
              )}
              {canSearchNow && (
                <button
                  type="button"
                  {...offlineGuard.getActionProps(searchingNow || kickstartCooldown)}
                  onClick={() => onSearchNow(item, ratingKey)}
                  aria-label={`${t("requests.searchNow")} — ${item.title}`}
                  className="btn btn-sm btn-gray btn-wrap"
                >
                  {searchingNow ? (
                    <Spinner className="h-4 w-4 shrink-0" />
                  ) : kickstartCooldown ? (
                    <CheckIcon className="h-4 w-4 shrink-0 text-positive animate-pop-in" />
                  ) : (
                    <SearchIcon className="h-4 w-4 shrink-0" />
                  )}
                  <span>
                    {kickstartCooldown ? t("requests.searchDispatched") : t("requests.searchNow")}
                  </span>
                </button>
              )}
              {showSyncingHint && (
                <span className="inline-flex items-center gap-1.5 px-1 text-footnote text-label-2">
                  <ClockIcon className="h-3.5 w-3.5 shrink-0 text-label-3" />
                  <span>{t("requests.syncingFromWatchlist")}</span>
                </span>
              )}
              {showSubtitlesAction && (
                <Link
                  to={subtitlesDeepLink}
                  aria-label={`${
                    subBadge != null ? t("requests.openSubtitles") : t("requests.requestSubtitles")
                  } — ${item.title}`}
                  className={`btn btn-sm btn-wrap gap-1.5 ${subBadge != null ? "btn-gray" : "btn-tinted"}`}
                >
                  <SubtitlesIcon className="h-4 w-4 shrink-0" />
                  <span>
                    {subBadge != null ? t("requests.openSubtitles") : t("requests.requestSubtitles")}
                  </span>
                  {subBadge != null && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-label-3" />}
                </Link>
              )}
              {showAskAssistant && (
                <button
                  type="button"
                  {...offlineGuard.getActionProps()}
                  onClick={() => onAskAssistant(item)}
                  aria-label={`${t("requests.askAssistant")} — ${item.title}`}
                  className="btn btn-sm btn-tinted btn-wrap gap-1.5"
                >
                  <ChatIcon className="h-4 w-4 shrink-0" />
                  <span>{t("requests.askAssistant")}</span>
                </button>
              )}
            </div>
            {showRemoveWatchlist ? (
              <button
                type="button"
                {...offlineGuard.getActionProps(removingWatchlist)}
                onClick={() => {
                  if (ratingKey) onRemoveWatchlist(item, ratingKey);
                }}
                aria-label={`${t("requests.removeFromWatchlist")} — ${item.title}`}
                className="btn btn-sm btn-gray btn-wrap gap-1.5 text-label-2 hover:text-danger-text"
              >
                {removingWatchlist ? <Spinner className="h-3.5 w-3.5 shrink-0" /> : <TrashIcon className="h-3.5 w-3.5 shrink-0" />}
                <span>{t("requests.removeFromWatchlist")}</span>
              </button>
            ) : showCancel ? (
              <button
                type="button"
                {...offlineGuard.getActionProps()}
                onClick={() => onCancel(item)}
                aria-label={`${t("requests.cancelRequest")} — ${item.title}`}
                className="btn btn-sm btn-wrap -mr-2 px-3 text-danger"
              >
                {t("requests.cancelRequest")}
              </button>
            ) : null}
          </div>
        </div>
      )}
    </article>
  );
});

