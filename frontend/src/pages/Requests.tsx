import {
  Suspense,
  forwardRef,
  lazy,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { useAuth } from "../auth";
import { usePolling } from "../hooks/usePolling";
import { useUndoableDelete } from "../hooks/useUndoableDelete";
import { useAppConfig } from "../appConfig";
import { formatShortDate } from "../utils/dateFormat";
import { getActiveDownloadSpeed, humanEtaLabel, isIdleDownloadSpeed } from "../utils/media";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";

import {
  api,
  ApiError,
  isAbortError,
  NetworkError,
  peekApiCache,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  subscribeApiCache,
  type GetRequestOptions,
  type LeavingSoonItem,
  type RequestSearchCandidate,
  type ServiceHealthMeta,
  type SubtitleRequestItem,
  type UserQuotaSummary,
  type UserRequestItem,
} from "../api";
import {
  AlertIcon,
  BookmarkIcon,
  ChatIcon,
  CheckIcon,
  ChevronDown,
  ChevronRight,
  ClockIcon,
  DiscordIcon,
  SendIcon,
  ExternalLinkIcon,
  HeartIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RefreshIcon,
  SearchIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  XIcon,
} from "../components/Icons";
import { EmptyState } from "../components/EmptyState";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { ServiceStatusNotice } from "../components/ServiceStatusNotice";
import { formatDegradedServices, formatServiceNames } from "../utils/statusMappers";
import { useReportIssue } from "../components/Layout";
import { AnimatedProgress } from "../components/Motion";
import { BarButton, NavBar } from "../components/NavBar";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { Poster } from "../components/Poster";
import { PullToRefresh } from "../components/PullToRefresh";
import { isTouchDevice } from "../utils/platform";
import {
  FilterStripSkeleton,
  MobileAlertStripSkeleton,
  RequestCardSkeleton,
  SearchRowsSkeleton,
  type MobileAlertStripSkeletonVariant,
} from "../components/Skeleton";
import { ContactOwnerActions, StuckBadge, StuckBanner, StuckReasonBlock } from "../components/StuckNotice";
import type { ToastData, ToastDiagnostic } from "../components/Toast";

const NotifyPrompt = lazy(() =>
  import("../components/Notifications").then((m) => ({ default: m.NotifyPrompt })),
);
const ConfirmSheet = lazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.ConfirmSheet })),
);
const Sheet = lazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.Sheet })),
);
const Toast = lazy(() =>
  import("../components/Toast").then((m) => ({ default: m.Toast })),
);

const POLL_INTERVAL = 10_000;
const IDLE_POLL_INTERVAL = 45_000;
const KICKSTART_COOLDOWN_MS = 20_000;
const POST_KICKSTART_FAST_POLL_MS = 30_000;
const REQUESTS_PAGE_SIZE = 50;
const REQUESTS_API_MAX_LIMIT = 200;
const REQUESTS_WINDOW_CONCURRENCY = 3;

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

function isDownloadsTelemetryDegraded(degraded?: Record<string, string> | null): boolean {
  if (!degraded) return false;
  return Boolean(
    degraded.downloads || degraded.qbittorrent || degraded.radarr || degraded.sonarr,
  );
}

/**
 * Reconcile retained older request pages against a fresh page-1 payload.
 *
 * - Any older item matched in `firstPage` (by id or normalized media identity)
 *   is updated in place with the latest live telemetry from `firstPage`.
 * - Any older item that was previously moving (`downloading`, `importing`, or
 *   `stuck`) and disappeared from `firstPage` (when download telemetry is not
 *   degraded) is transitioned out of the moving state so it never stays frozen.
 */
export function reconcileRetainedOlderRequests(
  retainedOlder: UserRequestItem[],
  firstPage: UserRequestItem[],
  options?: { downloadsDegraded?: boolean },
): UserRequestItem[] {
  if (retainedOlder.length === 0) return retainedOlder;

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
      const finishedDownload =
        older.status === "downloading" ||
        older.status === "importing" ||
        Boolean(older.has_file) ||
        Number(older.progress || 0) >= 100;
      return {
        ...older,
        status: finishedDownload ? ("completed" as const) : ("queued" as const),
        progress: finishedDownload ? 100 : 0,
        has_file: finishedDownload ? true : older.has_file,
        in_library: finishedDownload ? true : older.in_library,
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

  return changed ? next : retainedOlder;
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

type RequestItemWithKey = UserRequestItem & { rating_key?: string | null };

const ACTIVE_SUB_STATES = new Set([
  "in_progress",
  "queued",
  "extracting",
  "translating",
  "paused",
]);

const DONE_SUB_STATES = new Set(["available", "completed", "complete"]);

export type SubtitleIndex = Map<string, SubtitleRequestItem[]>;
export type DiscoverRequestStatus = Exclude<UserRequestItem["status"], "cancelled">;
export interface DiscoverStatusIndex {
  byRatingKey: Map<string, DiscoverRequestStatus>;
  byKindTitle: Map<
    string,
    Array<{ year: number | null; status: DiscoverRequestStatus; ratingKey: string | null }>
  >;
}
export type DiscoverRequestIndex = DiscoverStatusIndex;
export interface RequestedSessionEntry {
  title: string;
  media_type: string;
  year: number | null;
}

const DISCOVER_STATUS_PRIORITY: Record<DiscoverRequestStatus, number> = {
  stuck: 5,
  importing: 4,
  downloading: 3,
  queued: 2,
  completed: 1,
};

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

export function buildDiscoverRequestIndex(
  requests: RequestItemWithKey[],
  hiddenWatchlistKeys: ReadonlySet<string> = new Set(),
): DiscoverRequestIndex {
  return buildDiscoverStatusIndex(requests, hiddenWatchlistKeys);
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
    const status: DiscoverRequestStatus = r.status;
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
  const isZeroProgress = Number(item.progress || 0) === 0;
  return isZeroProgress && isIdleDownloadSpeed(item.download_speed as string | number | null | undefined);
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

export default function RequestsPage() {
  const { t, i18n } = useTranslation();
  const { user, sessionExpired } = useAuth();
  const isAdmin = user?.role === "admin";
  const navigate = useNavigate();
  const { openReportIssue } = useReportIssue();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const [searchParams, setSearchParams] = useSearchParams();

  const [initialCache] = useState(() => ({
    requests: peekApiCache<
      {
        requests: UserRequestItem[];
        quota?: UserQuotaSummary | null;
        has_more?: boolean;
      } & ServiceHealthMeta
    >("/requests/me"),
    leaving: peekApiCache<
      {
        configured: boolean;
        items: LeavingSoonItem[];
      } & ServiceHealthMeta
    >("/requests/leaving-soon"),
    subtitles: peekApiCache<{
      configured: boolean;
      language: string;
      requests: SubtitleRequestItem[];
    }>("/subtitles/me"),
  }));

  const [requests, setRequests] = useState<UserRequestItem[]>(
    () => initialCache.requests?.requests ?? [],
  );
  const [quota, setQuota] = useState<UserQuotaSummary | null>(
    () => initialCache.requests?.quota ?? null,
  );
  const [hasMore, setHasMore] = useState<boolean>(() => Boolean(initialCache.requests?.has_more));
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const loadedLimitRef = useRef<number>(REQUESTS_PAGE_SIZE);
  const retainedOlderRequestsRef = useRef<UserRequestItem[]>([]);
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

  // Search state (live input text & 350 ms debounce are isolated inside RequestsSearchInput)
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
  const [toast, setToast] = useState<ToastData | null>(null);
  const [hasShownToast, setHasShownToast] = useState(false);
  const toastRef = useRef<ToastData | null>(toast);
  toastRef.current = toast;
  useEffect(() => {
    if (toast) setHasShownToast(true);
  }, [toast]);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
      setQuota(data.quota ?? null);
      setRequestsDegraded(data.degraded ?? {});
      setRequestsMaintenance(data.maintenance ?? []);
      setAlertHint(writeRequestsAlertHint(data.requests, data.quota));
      if (loadedLimitRef.current <= REQUESTS_PAGE_SIZE) {
        setRequests(data.requests);
        setHasMore(Boolean(data.has_more));
      } else {
        retainedOlderRequestsRef.current = reconcileRetainedOlderRequests(
          retainedOlderRequestsRef.current,
          data.requests,
          { downloadsDegraded: isDownloadsTelemetryDegraded(data.degraded) },
        );
        setRequests(mergeRequestPages(data.requests, retainedOlderRequestsRef.current));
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
    }>("/subtitles/me", (data) => {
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

  const searchInputRef = useRef<RequestsSearchInputHandle>(null);
  // Only the newest search may write results. Without this a slower earlier
  // response could land last and replace the results for the query the user
  // is actually looking at.
  const searchSeqRef = useRef(0);

  const fetchMySubtitles = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    try {
      const res = await api.mySubtitles(force || signal ? { force, signal } : undefined);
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
    try {
      const res = await api.leavingSoon(force || signal ? { force, signal } : undefined);
      if (signal?.aborted || seq !== leavingSeqRef.current) return;
      setLeavingConfigured(Boolean(res.configured));
      setLeavingItems(res.items ?? []);
      setLeavingDegraded(res.degraded ?? {});
      setLeavingLoadFailed(false);
      setLeavingMaintenance(res.maintenance ?? []);
    } catch (err) {
      if (isAbortError(err) || seq !== leavingSeqRef.current) return;
      console.warn("Could not fetch leaving soon items:", err);
      setLeavingLoadFailed(true);
    } finally {
      if (!signal?.aborted && seq === leavingSeqRef.current) setLeavingLoading(false);
    }
  }, []);

  const fetchMyRequests = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    const seq = ++requestsSeqRef.current;
    const targetLimit = force ? loadedLimitRef.current : REQUESTS_PAGE_SIZE;
    try {
      const res = await fetchRequestsWindow(
        targetLimit,
        force
          ? { force: true }
          : signal
            ? { signal, revalidate: "await" }
            : undefined,
        (opts) => api.myRequests(opts),
      );
      if (signal?.aborted || seq !== requestsSeqRef.current) return;
      if (lastRequestsPayloadRef.current === res) return;
      lastRequestsPayloadRef.current = res;
      if (force) {
        retainedOlderRequestsRef.current =
          loadedLimitRef.current > REQUESTS_PAGE_SIZE
            ? res.requests.slice(REQUESTS_PAGE_SIZE)
            : [];
        setRequests(res.requests);
        setHasMore(Boolean(res.has_more));
      } else if (loadedLimitRef.current > REQUESTS_PAGE_SIZE) {
        retainedOlderRequestsRef.current = reconcileRetainedOlderRequests(
          retainedOlderRequestsRef.current,
          res.requests,
          { downloadsDegraded: isDownloadsTelemetryDegraded(res.degraded) },
        );
        setRequests(mergeRequestPages(res.requests, retainedOlderRequestsRef.current));
      } else {
        setRequests(res.requests);
        setHasMore(Boolean(res.has_more));
      }
      setQuota(res.quota ?? null);
      setRequestsDegraded(res.degraded ?? {});
      setRequestsMaintenance(res.maintenance ?? []);
      setAlertHint(writeRequestsAlertHint(res.requests, res.quota));
      setLoadFailed(false);
    } catch (err) {
      if (isAbortError(err) || seq !== requestsSeqRef.current) return;
      lastRequestsPayloadRef.current = null;
      console.warn("Could not fetch user requests:", err);
      // Otherwise a failed load looks exactly like "you have no requests".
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
      console.warn("Could not load older user requests:", err);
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
      setToast(null);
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
        setToast({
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
        setToast({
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
    [t],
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

  // Load supplementary subtitle badges and Leaving Soon items once on mount
  // in parallel with usePolling's initial fetchMyRequests() run.
  useEffect(() => {
    void fetchMySubtitles();
    void fetchLeavingSoon();
  }, [fetchMySubtitles, fetchLeavingSoon]);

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
    setSearching(false);
  }, []);

  // Discover search (debounced 350 ms in RequestsSearchInput).
  useEffect(() => {
    const trimmed = committedQuery.trim();
    if (!trimmed) {
      searchSeqRef.current++;
      setCandidates([]);
      setHasSearched(false);
      setSearchError(false);
      setSearchMaintenance(false);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setSearchError(false);
    setSearchMaintenance(false);
    void api
      .searchMedia(
        trimmed,
        searchType === "all" ? undefined : searchType,
        controller.signal,
      )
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
        console.warn("Discover search error:", err);
        setCandidates([]);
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
  }, [committedQuery, searchType, searchNonce]);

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
      const id = keyId || ratingKey || title;
      if (autoSearchingKeysRef.current[id] || kickstartCooldownKeysRef.current[id]) return;
      setAutoSearchingKeys((prev) => ({ ...prev, [id]: true }));
      setToast(null);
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
            setToast({
              id: `${Date.now()}-${id}`,
              type: "error",
              title: t("requests.kickstartMonitorWarningTitle"),
              message: localizedMsg,
              actionLabel,
              monitored: isMonitored,
              diagnostic: res.diagnostic || res.warning || undefined,
            });
          } else {
            setToast({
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
          startKickstartCooldown(id);
          activatePostKickstartFastPoll();
          void fetchMyRequests();
        } else if (
          res.blocked_by_limit ||
          res.status === "quota_exceeded" ||
          res.reason_code === "quota_exceeded"
        ) {
          setToast({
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
          setToast({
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
          setToast({
            id: `${Date.now()}-${id}`,
            type: "error",
            title: t("requests.kickstartFailedTitle"),
            message: t("requests.autoSearchFailed", { title, error: localizedErr }),
            diagnostic: code ? { code } : undefined,
          });
        }
      } catch (err: unknown) {
        console.error("Auto-search error:", err);
        const { message: error, diagnostic } = resolveRequestMutationError(
          err,
          t,
          t("requests.errors.auto_search_failed"),
        );

        setToast({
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
    [t, resolveApiMessage, startKickstartCooldown, activatePostKickstartFastPoll, fetchMyRequests],
  );

  const handleCreateRequest = useCallback(
    async (candidate: RequestSearchCandidate) => {
      setRequestingKeys((prev) => ({ ...prev, [candidate.rating_key]: true }));
      setToast(null);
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
        setRequestedKeys((prev) => ({
          ...prev,
          [candidate.rating_key]: {
            title: candidate.title,
            media_type: candidate.media_type,
            year: candidate.year ?? null,
          },
        }));
        if (res.quota_exceeded || res.reason_code === "quota_exceeded") {
          setToast({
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
          setToast({
            id: `${Date.now()}-${candidate.rating_key}`,
            type: "success",
            title: t("requests.requestCreatedTitle"),
            message: successMsg,
            badge: t("requests.watchlistBadge"),
          });
        }
        void fetchMyRequests();
      } catch (err: unknown) {
        console.error("Create request failed:", err);
        const { message, diagnostic } = resolveRequestMutationError(
          err,
          t,
          t("requests.failedToRequest"),
        );
        setToast({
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
    [t, resolveApiMessage, fetchMyRequests],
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
        setToast({
          id: `cancel-${Date.now()}`,
          type: "warning",
          title: t("requests.cancelPartialTitle"),
          message: isAdmin
            ? t("requests.cancelPartialWarningAdmin", { title: cancelledTitle })
            : t("requests.cancelPartialWarning", { title: cancelledTitle }),
          durationMs: 10000,
          diagnostic: adminDiagnostic,
          action: isAdmin
            ? {
                label: t("requests.cancelPartialOpenDownloads"),
                onClick: () => {
                  setToast(null);
                  navigate("/admin?tab=downloads");
                },
              }
            : {
                label: t("requests.cancelPartialReportAction"),
                onClick: () => {
                  setToast(null);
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
        setToast({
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
        setToast({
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
      console.error("Cancel request failed:", err);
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
      payload: { ratingKey: string; title: string },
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
    (payload: { ratingKey: string; title: string }, err: unknown) => {
      if (!mountedRef.current || hasPendingWatchlistDeleteRef.current()) return;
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
      setToast({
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
    [t],
  );

  const handleWatchlistFlush = useCallback((toastId: string) => {
    setToast((cur) => (cur?.id === toastId ? null : cur));
  }, []);

  const {
    hiddenKeys: hiddenWatchlistKeys,
    inFlightKeys: inFlightWatchlistKeys,
    schedule: scheduleWatchlistDelete,
    undo: undoWatchlistDelete,
    flushIfToast: flushWatchlistDeleteIfToast,
    setToastPaused: setWatchlistToastPaused,
    hasPending: hasPendingWatchlistDelete,
  } = useUndoableDelete<string, { ratingKey: string; title: string }>({
    durationMs: UNDO_DELETE_DURATION_MS,
    commit: commitWatchlistRemove,
    onCommitError: handleWatchlistCommitError,
    onFlush: handleWatchlistFlush,
    onUndo: () => {
      setToast(null);
    },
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
      if (!scheduleWatchlistDelete(ratingKey, { ratingKey, title: item.title }, toastId)) {
        return;
      }
      setToast({
        id: toastId,
        type: "info",
        title: t("requests.watchlistRemovedTitle"),
        message: t("requests.watchlistRemovedToast", { title: item.title }),
        durationMs: UNDO_DELETE_DURATION_MS,
        undoLabel: t("common.undo"),
        onUndo: () => undoWatchlistRemove(ratingKey),
      });
    },
    [scheduleWatchlistDelete, t, undoWatchlistRemove],
  );

  const handleToastClose = useCallback(() => {
    const currentToast = toastRef.current;
    if (currentToast) {
      flushWatchlistDeleteIfToast(currentToast.id);
    }
    setToast(null);
  }, [flushWatchlistDeleteIfToast]);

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

  // Disambiguated existing request status lookup for Discover search candidates
  const discoverStatusIndex = useMemo(
    () => buildDiscoverStatusIndex(visibleRequests),
    [visibleRequests],
  );

  const candidateStatuses = useMemo(
    () => candidates.map((c) => matchDiscoverCandidateStatus(c, discoverStatusIndex)),
    [candidates, discoverStatusIndex],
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

  const hasRequestsDegraded = Object.keys(requestsDegraded).length > 0;
  const hasRequestsMaintenance = requestsMaintenance.length > 0;
  const hasLeavingDegraded = Object.keys(leavingDegraded).length > 0;
  const hasLeavingMaintenance = leavingMaintenance.length > 0;
  const requestsDegradedServices = useMemo(
    () => formatDegradedServices(requestsDegraded, isAdmin, t),
    [requestsDegraded, isAdmin, t],
  );
  const requestsMaintenanceServices = useMemo(
    () => formatServiceNames(requestsMaintenance, isAdmin, t),
    [requestsMaintenance, isAdmin, t],
  );
  const leavingMaintenanceServices = useMemo(
    () => formatServiceNames(leavingMaintenance, isAdmin, t),
    [leavingMaintenance, isAdmin, t],
  );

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

  const handleCardCancel = useCallback((item: RequestItemWithKey) => {
    setItemToCancel(item);
  }, []);

  const pullRefreshes = isTouchDevice();

  return (
    <div className="pb-tabbar">
      <PullToRefresh onRefresh={() => refreshAll(true)} />
      <NavBar
        title={t("requests.title")}
        large
        trailing={
          // On touch screens pulling the list down refreshes it, so the
          // corner keeps no button a thumb would have to stretch for.
          pullRefreshes ? undefined : (
            <BarButton
              label={t("requests.refresh")}
              onClick={() => void handleManualRefresh()}
            >
              <RefreshIcon className={`h-5 w-5 ${refreshing ? "animate-spin text-accent-text" : ""}`} />
            </BarButton>
          )
        }
      >
        <RequestsSearchInput
          ref={searchInputRef}
          searching={searching}
          onHasQueryChange={handleHasQueryChange}
          onCommitQuery={handleCommitQuery}
          onClear={handleClearSearch}
        />
      </NavBar>

      <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
        {searchActive && (
          /* Search results replace the list while a query is typed, as in any
             iOS search: two stacked lists competed for the same attention. */
          <section className="animate-fade-in">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2" role="group" aria-label={t("requests.typeFilterAria")}>
                {(
                  [
                    { key: "all", label: t("requests.tabs.all") },
                    { key: "movie", label: t("requests.filterMovies") },
                    { key: "show", label: t("requests.filterShows") },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={searchType === opt.key}
                    onClick={() => setSearchType(opt.key)}
                    className="pill"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <h2 className="group-header pb-0">
                {searching && candidates.length === 0
                  ? t("requests.searching")
                  : t("requests.resultsCount", { count: candidates.length })}
              </h2>
            </div>

            {candidates.length > 0 ? (
              <ul className="group-list">
                {candidates.map((c, idx) => (
                  <DiscoverCandidateRow
                    key={c.rating_key}
                    candidate={c}
                    existingStatus={candidateStatuses[idx] ?? null}
                    isRequesting={Boolean(requestingKeys[c.rating_key])}
                    isSessionRequested={
                      Boolean(requestedKeys[c.rating_key]) && !hiddenWatchlistKeys.has(c.rating_key)
                    }
                    onRequest={handleCreateRequest}
                  />
                ))}
              </ul>
            ) : hasSearched && !searching ? (
              searchMaintenance && !searchError ? (
                <div role="status" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                    <ClockIcon className="h-6 w-6" />
                  </span>
                  <p className="mt-3 text-body font-semibold text-label">{t("requests.searchMaintenanceTitle")}</p>
                  <p className="mt-1.5 max-w-sm text-subhead text-label-2">{t("requests.searchMaintenanceBlurb")}</p>
                </div>
              ) : searchError ? (
                <div role="alert" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                    <AlertIcon className="h-6 w-6" />
                  </span>
                  <p className="mt-3 text-body font-semibold text-label">{t("requests.searchFailed")}</p>
                  <button
                    type="button"
                    onClick={() => setSearchNonce((n) => n + 1)}
                    className="btn btn-sm btn-gray mt-4"
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : (
                <EmptyState
                  framed
                  icon={<SearchIcon className="h-7 w-7" />}
                  title={t("requests.noCandidatesTitle")}
                  blurb={t("requests.noCandidates", { query: committedQuery })}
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
              )
            ) : (
              <SearchRowsSkeleton count={4} />
            )}
          </section>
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
                    onClick={() => selectTab(tab.key)}
                    className="pill"
                  >
                    {tab.live && (
                      <span className="relative flex h-2 w-2">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-70" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
                      </span>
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
              {activeTab !== "leaving" && (
                <MobileRequestsAlertStrip
                  quota={quota}
                  showQuota={hasQuotaLimits && Boolean(quota)}
                  stuckCount={stuckRequests.length}
                  stuckSummary={stuckSummary}
                  showStuck={
                    !loading &&
                    filteredRequests.length > 0 &&
                    activeTab !== "completed" &&
                    activeTab !== "watchlist" &&
                    stuckRequests.length > 0
                  }
                  lang={lang}
                />
              )}
              {activeTab !== "leaving" && hasQuotaLimits && quota && (
                <div className="hidden sm:block">
                  <QuotaMeterBanner quota={quota} lang={lang} />
                </div>
              )}
              {activeTab === "leaving" ? (
                leavingLoading && leavingItems.length === 0 ? (
                  <RequestCardSkeleton />
                ) : leavingItems.length > 0 ? (
                  <div className="space-y-4">
                    {!leavingLoadFailed && hasLeavingMaintenance && (
                      <ServiceStatusNotice
                        kind="maintenance"
                        variant="banner"
                        message={t("requests.leavingMaintenanceWarning", {
                          services: leavingMaintenanceServices,
                        })}
                        onRetry={() => void fetchLeavingSoon(true)}
                      />
                    )}
                    {leavingLoadFailed && (
                      <InlineErrorBanner
                        message={t("requests.leavingLoadFailed")}
                        onRetry={() => void fetchLeavingSoon(true)}
                      />
                    )}
                    {!leavingLoadFailed && hasLeavingDegraded && (
                      <InlineErrorBanner
                        message={t("requests.leavingDegradedWarning")}
                        onRetry={() => void fetchLeavingSoon(true)}
                      />
                    )}
                    <p className="text-subhead text-label-2">{t("requests.leavingSoonBlurb")}</p>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {leavingItems.map((item) => {
                        const key = `${item.collection_id}:${item.media_server_id}`;
                        return (
                          <LeavingSoonCard
                            key={key}
                            item={item}
                            rescuing={Boolean(rescuingIds[key])}
                            onRescue={handleRescue}
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : leavingLoadFailed ? (
                  <EmptyState
                    tone="amber"
                    icon={<AlertIcon className="h-7 w-7" />}
                    title={t("requests.leavingLoadFailed")}
                    blurb={t("requests.leavingLoadFailedBlurb")}
                    action={
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => void fetchLeavingSoon(true)}
                          className="btn btn-gray"
                        >
                          {t("common.retry")}
                        </button>
                        <button
                          type="button"
                          onClick={() => selectTab("all")}
                          className="btn btn-plain"
                        >
                          {t("requests.tabs.all")}
                        </button>
                      </div>
                    }
                  />
                ) : hasLeavingMaintenance ? (
                  <ServiceStatusNotice
                    kind="maintenance"
                    variant="empty"
                    framed={false}
                    title={t("requests.leavingMaintenanceTitle")}
                    message={t("requests.leavingMaintenanceWarning", {
                      services: leavingMaintenanceServices,
                    })}
                    onRetry={() => void fetchLeavingSoon(true)}
                    secondaryAction={
                      <button
                        type="button"
                        onClick={() => selectTab("all")}
                        className="btn btn-plain"
                      >
                        {t("requests.tabs.all")}
                      </button>
                    }
                  />
                ) : hasLeavingDegraded ? (
                  <EmptyState
                    tone="amber"
                    icon={<AlertIcon className="h-7 w-7" />}
                    title={t("requests.tabs.leaving")}
                    blurb={t("requests.leavingDegradedWarning")}
                    action={
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          onClick={() => void fetchLeavingSoon(true)}
                          className="btn btn-gray"
                        >
                          {t("common.retry")}
                        </button>
                        <button
                          type="button"
                          onClick={() => selectTab("all")}
                          className="btn btn-plain"
                        >
                          {t("requests.tabs.all")}
                        </button>
                      </div>
                    }
                  />
                ) : (
                  <EmptyState
                    icon={<ClockIcon className="h-7 w-7" />}
                    title={t("requests.leavingEmpty")}
                    blurb={t("requests.leavingEmptyBlurb")}
                    action={
                      <button
                        type="button"
                        onClick={() => selectTab("all")}
                        className="btn btn-gray"
                      >
                        {t("requests.tabs.all")}
                      </button>
                    }
                  />
                )
              ) : loading ? (
                <RequestCardSkeleton variant="compact" />
              ) : (
                <>
                  {loadFailed && requests.length > 0 && (
                    <InlineErrorBanner
                      message={t("requests.loadFailed")}
                      onRetry={() => void fetchMyRequests(true)}
                      className="mb-4"
                    />
                  )}
                  {!loadFailed && hasRequestsMaintenance && requests.length > 0 && (
                    <ServiceStatusNotice
                      kind="maintenance"
                      variant="banner"
                      message={t("requests.maintenanceWarning", {
                        services: requestsMaintenanceServices,
                      })}
                      onRetry={() => void fetchMyRequests(true)}
                      className="mb-4"
                    />
                  )}
                  {!loadFailed && hasRequestsDegraded && (
                    <InlineErrorBanner
                      message={t("requests.degradedWarning", {
                        services: requestsDegradedServices,
                      })}
                      onRetry={() => void fetchMyRequests(true)}
                      className="mb-4"
                    />
                  )}
                  {filteredRequests.length > 0 ? (
                    <>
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
                        <Suspense fallback={null}>
                          <NotifyPrompt variant="requests" show />
                        </Suspense>
                      )}
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        {filteredRequests.map((item) => {
                          const rk = resolveRatingKey(item);
                          const subBadge = matchSubtitleStatusForCard(item, subtitleIndex);
                          return (
                            <RequestCard
                              key={item.id}
                              item={item}
                              ratingKey={rk}
                              lang={lang}
                              searchingNow={Boolean(autoSearchingKeys[item.id])}
                              kickstartCooldown={Boolean(kickstartCooldownKeys[item.id])}
                              removingWatchlist={Boolean(rk && inFlightWatchlistKeys.has(rk))}
                              subtitlesConfigured={subtitlesConfigured}
                              subBadge={subBadge}
                              onSearchNow={handleCardSearchNow}
                              onRemoveWatchlist={handleCardRemoveWatchlist}
                              onAskAssistant={askAssistantForRequest}
                              onCancel={handleCardCancel}
                            />
                          );
                        })}
                      </div>
                      {canLoadOlderInTab && (
                        <div className="mt-4 flex flex-col items-center gap-2">
                          {loadMoreError && (
                            <p role="alert" className="text-footnote text-warning">
                              {t("requests.loadOlderFailed")}
                            </p>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleLoadOlder()}
                            disabled={loadingMore}
                            className="btn btn-gray min-w-[200px]"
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
                  ) : loadFailed && requests.length === 0 ? (
                    /* A failed load is not an empty list — say which one it is. */
                    <EmptyState
                      tone="amber"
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
                  ) : hasRequestsMaintenance && requests.length === 0 ? (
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
                            {loadMoreError && (
                              <p role="alert" className="text-footnote text-warning">
                                {t("requests.loadOlderFailed")}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center justify-center gap-2">
                              <button
                                type="button"
                                onClick={() => void handleLoadOlder()}
                                disabled={loadingMore}
                                className="btn btn-filled min-w-[200px]"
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

      {(hasOpenedCancel || itemToCancel !== null) && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {/* Floating Viewport-Sticky Toast Notification */}
      {(hasShownToast || toast !== null) && (
        <Suspense fallback={null}>
          <Toast
            toast={toast}
            showDiagnostics={isAdmin}
            onClose={handleToastClose}
            onPauseChange={setWatchlistToastPaused}
          />
        </Suspense>
      )}
    </div>
  );
}

type RequestsSearchInputHandle = {
  focus: () => void;
  clear: () => void;
};

const RequestsSearchInput = memo(
  forwardRef<
    RequestsSearchInputHandle,
    {
      searching: boolean;
      onHasQueryChange: (hasQuery: boolean) => void;
      onCommitQuery: (query: string) => void;
      onClear: () => void;
    }
  >(function RequestsSearchInput(
    { searching, onHasQueryChange, onCommitQuery, onClear },
    ref,
  ) {
    const { t } = useTranslation();
    const [value, setValue] = useState("");
    const inputRef = useRef<HTMLInputElement>(null);
    const debounceTimerRef = useRef<number | null>(null);
    const wasNonEmptyRef = useRef(false);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          inputRef.current?.focus();
        },
        clear: () => {
          if (debounceTimerRef.current !== null) {
            window.clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
          }
          wasNonEmptyRef.current = false;
          setValue("");
        },
      }),
      [],
    );

    useEffect(() => {
      return () => {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
      };
    }, []);

    const handleChange = (next: string) => {
      setValue(next);
      const trimmed = next.trim();
      const isNonEmpty = trimmed.length > 0;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (isNonEmpty !== wasNonEmptyRef.current) {
        wasNonEmptyRef.current = isNonEmpty;
        onHasQueryChange(isNonEmpty);
      }
      if (!isNonEmpty) {
        onCommitQuery("");
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        onCommitQuery(trimmed);
      }, 350);
    };

    const handleClear = () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      wasNonEmptyRef.current = false;
      setValue("");
      onClear();
    };

    return (
      <div className="relative mt-3 flex items-center">
        <SearchIcon className="pointer-events-none absolute left-3.5 h-5 w-5 text-label-3" />
        <input
          ref={inputRef}
          type="text"
          inputMode="search"
          enterKeyHint="search"
          value={value}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={t("requests.searchPlaceholder")}
          aria-label={t("requests.searchPlaceholder")}
          className="search-field"
        />
        {searching ? (
          <Spinner className="absolute right-3.5 h-5 w-5 text-label-3" />
        ) : value ? (
          <button
            type="button"
            onClick={handleClear}
            className="absolute right-0 flex h-11 w-11 items-center justify-center"
            aria-label={t("requests.clearSearch")}
          >
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-label-3 text-canvas">
              <XIcon className="h-3 w-3 [stroke-width:3]" />
            </span>
          </button>
        ) : null}
      </div>
    );
  }),
);

const DiscoverCandidateRow = memo(function DiscoverCandidateRow({
  candidate,
  existingStatus,
  isRequesting,
  isSessionRequested,
  onRequest,
}: {
  candidate: RequestSearchCandidate;
  existingStatus: DiscoverRequestStatus | null;
  isRequesting: boolean;
  isSessionRequested: boolean;
  onRequest: (candidate: RequestSearchCandidate) => void;
}) {
  const { t } = useTranslation();
  const isRequested = Boolean(existingStatus || isSessionRequested);
  const mediaTypeLabel =
    normalizeRequestMediaType(candidate.media_type) === "movie"
      ? t("subtitles.movie")
      : t("subtitles.show");
  const badgeConfig = existingStatus ? DISCOVER_STATUS_BADGE[existingStatus] : null;
  const statusToneClass = badgeConfig
    ? badgeConfig.toneClass
    : isSessionRequested
      ? "bg-positive/[0.14] text-positive"
      : "btn-tinted";

  return (
    <li className="row gap-3.5 py-3">
      <Poster src={candidate.thumb} alt={candidate.title} className="h-[72px] w-12 rounded-lg" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <p
            className="min-w-0 truncate text-body font-semibold text-label"
            title={candidate.title}
          >
            {candidate.title}
          </p>
          {candidate.year != null && (
            <span className="inline-flex shrink-0 items-center rounded-md bg-fill-2 px-2 py-0.5 text-caption font-medium tabular-nums text-label-2">
              {candidate.year}
            </span>
          )}
          <span className="inline-flex shrink-0 items-center rounded-md bg-fill-2 px-2 py-0.5 text-caption font-medium text-label-2">
            {mediaTypeLabel}
          </span>
        </div>
        {candidate.summary && (
          <p className="mt-1 line-clamp-1 text-footnote text-label-3">
            {candidate.summary}
          </p>
        )}
      </div>
      <button
        type="button"
        disabled={isRequesting || isRequested}
        onClick={() => void onRequest(candidate)}
        className={[
          "btn btn-sm shrink-0 disabled:opacity-100",
          statusToneClass,
        ].join(" ")}
      >
        {isRequesting ? (
          <Spinner className="h-4 w-4" />
        ) : badgeConfig ? (
          <>
            {badgeConfig.icon === "check" ? (
              <CheckIcon className="h-4 w-4 [stroke-width:2.6]" />
            ) : badgeConfig.icon === "alert" ? (
              <AlertIcon className="h-4 w-4 [stroke-width:2.2]" />
            ) : (
              <ClockIcon className="h-4 w-4 [stroke-width:2.2]" />
            )}
            <span>{t(badgeConfig.labelKey)}</span>
          </>
        ) : isSessionRequested ? (
          <>
            <CheckIcon className="h-4 w-4 [stroke-width:2.6]" />
            <span>{t("requests.requested")}</span>
          </>
        ) : (
          <span>{t("requests.request")}</span>
        )}
      </button>
    </li>
  );
});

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
  searchingNow,
  kickstartCooldown,
  removingWatchlist,
  subtitlesConfigured,
  subBadge,
  onSearchNow,
  onRemoveWatchlist,
  onAskAssistant,
  onCancel,
}: {
  item: RequestItemWithKey;
  ratingKey: string | null;
  lang: "el" | "en";
  searchingNow: boolean;
  kickstartCooldown: boolean;
  removingWatchlist: boolean;
  subtitlesConfigured: boolean;
  subBadge: CardSubtitleState | null;
  onSearchNow: (item: RequestItemWithKey, ratingKey: string | null) => void;
  onRemoveWatchlist: (item: RequestItemWithKey, ratingKey: string) => void;
  onAskAssistant: (item: RequestItemWithKey) => void;
  onCancel: (item: RequestItemWithKey) => void;
}) {
  const { t } = useTranslation();
  const { openReportIssue } = useReportIssue();
  const {
    owner_name: owner,
    discord_invite_url: discordInvite,
    discord_configured: discordConfigured,
  } = useAppConfig();
  const [actionsOpen, setActionsOpen] = useState(false);
  const [hasOpenedActions, setHasOpenedActions] = useState(false);
  useEffect(() => {
    if (actionsOpen) setHasOpenedActions(true);
  }, [actionsOpen]);
  const isDownloading = item.status === "downloading";
  const isImporting = item.status === "importing";
  const isIdle = isIdleDownload(item);
  const isActivelyDownloading = isDownloading && !isIdle;
  const isCompleted = item.status === "completed";
  const isCancelled = item.status === "cancelled";
  const isStuck = item.status === "stuck";
  const isQueued = item.status === "queued";
  const showUnmonitoredNote = item.monitored === false && !isCompleted && !isCancelled;
  const eta = humanEtaLabel(item.eta, lang);
  const activeSpeed = getActiveDownloadSpeed(item.download_speed);
  const progress = Math.max(0, Math.min(100, Number(item.progress || 0)));
  const showSyncingHint = !item.in_library && !isCompleted && !isCancelled && !item.held_reason;
  const showSubtitlesAction =
    subtitlesConfigured && (isCompleted || item.has_file === true) && !isCancelled;
  const showPlexLink = Boolean(
    item.plex_url && (isCompleted || item.has_file === true) && !isCancelled,
  );
  const showAskAssistant = Boolean(item.held_reason) || isQueued;
  const showRemoveWatchlist = Boolean(isCompleted && ratingKey);
  const showCancel = !isCompleted && !isCancelled;
  const needsOwner = Boolean(item.needs_owner);
  const canSearchNow = canKickstart(item);
  const stuckSummary = t("requests.stuckCardSummary", { title: item.title });
  const showDiscordEscalation = needsOwner && Boolean(discordInvite);
  const hasStuckOverflow =
    showDiscordEscalation ||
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
      className={`flex flex-col rounded-card bg-surface p-4 transition-colors duration-200 hover:bg-surface-2 ${
        isStuck ? "ring-1 ring-inset ring-warning/25" : ""
      }`}
    >
      <div className="flex gap-3.5">
        <Poster
          src={item.poster ?? item.thumb}
          alt={item.title}
          className="h-24 w-16 rounded-[10px]"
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
                isIdle ? "tag-gray" : (STATUS_TAG[item.status] ?? "tag-gray")
              }`}
            >
              {isActivelyDownloading && (
                <span
                  aria-hidden="true"
                  className="dot-live h-1.5 w-1.5 rounded-full bg-current"
                />
              )}
              {isIdle ? t("requests.waitingToStart") : t(`requests.status.${item.status}`)}
            </span>
            {subBadge === "in_progress" && (
              <span className="tag tag-orange">
                <span
                  aria-hidden="true"
                  className="dot-live h-1.5 w-1.5 rounded-full bg-current"
                />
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
              {isIdle
                ? t("requests.waitingForDownload")
                : eta
                  ? t("now.timeLeft", { time: eta })
                  : t("requests.status.downloading")}
              {activeSpeed && (
                <span className="tabular-nums text-label-3"> · {activeSpeed}</span>
              )}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-label">
              {Math.round(progress)}%
            </span>
          </div>
          <AnimatedProgress
            value={isIdle ? 0 : Math.max(2, progress)}
            active={isActivelyDownloading}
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
            <div className="mt-4 flex flex-wrap items-stretch gap-2 border-t border-sep pt-3">
              {needsOwner && (
                <button
                  type="button"
                  onClick={() => openReportIssue({ initialSummary: stuckSummary })}
                  className="btn btn-filled btn-wrap min-w-[180px] flex-1 px-4"
                >
                  {discordConfigured ? (
                    <DiscordIcon className="h-4 w-4 shrink-0" />
                  ) : (
                    <SendIcon className="h-4 w-4 shrink-0" />
                  )}
                  <span>{t("status.stuck.reportInApp", { owner })}</span>
                </button>
              )}
              {!needsOwner && canSearchNow && (
                <button
                  type="button"
                  disabled={searchingNow || kickstartCooldown}
                  onClick={() => onSearchNow(item, ratingKey)}
                  aria-label={`${t("requests.searchNow")} — ${item.title}`}
                  className="btn btn-filled btn-wrap min-w-[180px] flex-1 px-4"
                >
                  {searchingNow ? (
                    <Spinner className="h-4 w-4 shrink-0" />
                  ) : kickstartCooldown ? (
                    <CheckIcon className="h-4 w-4 shrink-0" />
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
                  onClick={() => setActionsOpen(true)}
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
          )}
          {hasStuckOverflow && (hasOpenedActions || actionsOpen) && (
            <Suspense fallback={null}>
              <Sheet
                open={actionsOpen}
                onClose={() => setActionsOpen(false)}
                title={t("common.actionsSheetTitle", { title: item.title })}
              >
                <div className="flex flex-col gap-2.5 pt-1">
                  {showPlexLink && (
                    <a
                      href={item.plex_url!}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => setActionsOpen(false)}
                      className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                    >
                      <PlayIcon className="h-4 w-4 shrink-0 fill-current text-label-2" />
                      <span className="flex-1">{t("requests.watchOnPlex")}</span>
                      <ExternalLinkIcon className="h-4 w-4 shrink-0 text-label-3" />
                    </a>
                  )}
                  {showSubtitlesAction && (
                    <Link
                      to={subtitlesDeepLink}
                      onClick={() => setActionsOpen(false)}
                      className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                    >
                      <SubtitlesIcon className="h-4 w-4 shrink-0 text-label-2" />
                      <span>
                        {subBadge != null ? t("requests.openSubtitles") : t("requests.requestSubtitles")}
                      </span>
                    </Link>
                  )}
                  {showDiscordEscalation && (
                    <a
                      href={discordInvite!}
                      target="_blank"
                      rel="noreferrer noopener"
                      onClick={() => setActionsOpen(false)}
                      className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                    >
                      <DiscordIcon className="h-4 w-4 shrink-0 text-label-2" />
                      <span className="flex-1">{t("status.stuck.contactDiscord", { owner })}</span>
                      <ExternalLinkIcon className="h-4 w-4 shrink-0 text-label-3" />
                    </a>
                  )}
                  {showRemoveWatchlist ? (
                    <button
                      type="button"
                      disabled={removingWatchlist}
                      onClick={() => {
                        setActionsOpen(false);
                        if (ratingKey) onRemoveWatchlist(item, ratingKey);
                      }}
                      className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                    >
                      {removingWatchlist ? (
                        <Spinner className="h-4 w-4 shrink-0" />
                      ) : (
                        <TrashIcon className="h-4 w-4 shrink-0" />
                      )}
                      <span>{t("requests.removeFromWatchlist")}</span>
                    </button>
                  ) : showCancel ? (
                    <button
                      type="button"
                      onClick={() => {
                        setActionsOpen(false);
                        onCancel(item);
                      }}
                      className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                    >
                      <XIcon className="h-4 w-4 shrink-0" />
                      <span>{t("requests.cancelRequest")}</span>
                    </button>
                  ) : null}
                </div>
              </Sheet>
            </Suspense>
          )}
        </>
      )}

      {!isStuck && hasActions && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-sep pt-3">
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
                disabled={searchingNow || kickstartCooldown}
                onClick={() => onSearchNow(item, ratingKey)}
                aria-label={`${t("requests.searchNow")} — ${item.title}`}
                className="btn btn-sm btn-gray btn-wrap"
              >
                {searchingNow ? (
                  <Spinner className="h-4 w-4 shrink-0" />
                ) : kickstartCooldown ? (
                  <CheckIcon className="h-4 w-4 shrink-0 text-positive" />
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
              disabled={removingWatchlist}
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
              onClick={() => onCancel(item)}
              aria-label={`${t("requests.cancelRequest")} — ${item.title}`}
              className="btn btn-sm btn-wrap -mr-2 px-3 text-danger"
            >
              {t("requests.cancelRequest")}
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
});

const LeavingSoonCard = memo(function LeavingSoonCard({
  item,
  rescuing,
  onRescue,
}: {
  item: LeavingSoonItem;
  rescuing: boolean;
  onRescue: (item: LeavingSoonItem) => void;
}) {
  const { t } = useTranslation();
  const countdown =
    item.days_left <= 0
      ? t("requests.daysLeftToday")
      : item.days_left === 1
        ? t("requests.daysLeftOne")
        : t("requests.daysLeft", { days: item.days_left });
  const urgent = item.days_left <= 3;

  return (
    <article className="flex flex-col rounded-card bg-surface p-4 transition-colors duration-200 hover:bg-surface-2">
      <div className="flex gap-3.5">
        <Poster src={item.poster} alt={item.title} className="h-24 w-16 rounded-[10px]" />

        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-body font-semibold text-label" title={item.title}>
            {item.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              item.year,
              item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className={`tag ${urgent ? "tag-red" : "tag-amber"}`}>
              <ClockIcon className="h-3.5 w-3.5" />
              {countdown}
            </span>
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-sep pt-3">
        <button
          type="button"
          disabled={rescuing}
          onClick={() => void onRescue(item)}
          className="btn btn-sm btn-filled gap-1.5"
        >
          {rescuing ? <Spinner className="h-4 w-4" /> : <HeartIcon className="h-4 w-4" />}
          <span>{rescuing ? t("requests.rescuing") : t("requests.rescue")}</span>
        </button>
        {item.plex_url && (
          <a
            href={item.plex_url}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm btn-gray gap-1.5"
          >
            <PlayIcon className="h-3.5 w-3.5 fill-current" />
            <span>{t("requests.watchOnPlex")}</span>
            <ExternalLinkIcon className="h-3.5 w-3.5 opacity-80" />
          </a>
        )}
      </div>
    </article>
  );
});

function formatQuotaCompactSummary(
  quota: UserQuotaSummary,
  t: TFunction,
): string | null {
  const hasMovie = Boolean(quota.movie && quota.movie.limit != null && quota.movie.limit > 0);
  const hasShow = Boolean(quota.show && quota.show.limit != null && quota.show.limit > 0);
  if (hasMovie && hasShow && quota.movie && quota.show) {
    return t("requests.mobileAlert.quotaCompactPair", {
      mUsed: quota.movie.used,
      mLimit: quota.movie.limit,
      sUsed: quota.show.used,
      sLimit: quota.show.limit,
    });
  }
  if (hasMovie && quota.movie) {
    return t("requests.quotaBannerMovies", {
      used: quota.movie.used,
      limit: quota.movie.limit,
    });
  }
  if (hasShow && quota.show) {
    return t("requests.quotaBannerShows", {
      used: quota.show.used,
      limit: quota.show.limit,
    });
  }
  const watchlistCap = quota.movie?.watchlist_cap ?? quota.show?.watchlist_cap ?? null;
  const watchlistUsage = quota.movie?.watchlist_usage ?? quota.show?.watchlist_usage ?? null;
  if (watchlistCap != null && watchlistCap > 0 && watchlistUsage != null) {
    return t("chat.widgets.watchlistCapCount", {
      used: watchlistUsage,
      limit: watchlistCap,
    });
  }
  return null;
}

function QuotaMeterDetails({
  quota,
  lang,
  hideTitle = false,
  headingAs = "p",
}: {
  quota: UserQuotaSummary;
  lang: "el" | "en";
  hideTitle?: boolean;
  headingAs?: "h2" | "p";
}) {
  const { t } = useTranslation();
  const rawReset = quota.movie?.reset_date || quota.show?.reset_date;
  const resetDate = formatShortDate(rawReset, lang);
  const exceeded = Boolean(quota.any_exceeded);

  const movieCap = quota.movie?.watchlist_cap;
  const movieUsage = quota.movie?.watchlist_usage;
  const showCap = quota.show?.watchlist_cap;
  const showUsage = quota.show?.watchlist_usage;
  const watchlistCap = movieCap ?? showCap ?? null;
  const watchlistUsage = movieUsage ?? showUsage ?? null;

  const hasMovieBar = Boolean(quota.movie && quota.movie.limit != null && quota.movie.limit > 0);
  const hasShowBar = Boolean(quota.show && quota.show.limit != null && quota.show.limit > 0);
  const HeadingTag = headingAs;

  return (
    <div className="min-w-0 flex-1">
      {(!hideTitle || (watchlistCap != null && watchlistCap > 0 && watchlistUsage != null) || resetDate) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {!hideTitle && (
            <HeadingTag
              className={
                exceeded
                  ? "text-body font-semibold text-label"
                  : "text-subhead font-semibold text-label"
              }
            >
              {exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle")}
            </HeadingTag>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {watchlistCap != null && watchlistCap > 0 && watchlistUsage != null && (
              <span
                className={`tag tabular-nums ${
                  watchlistUsage >= watchlistCap ? "tag-amber" : "tag-gray"
                }`}
              >
                {t("chat.widgets.watchlistCapCount", {
                  used: watchlistUsage,
                  limit: watchlistCap,
                })}
              </span>
            )}
            {resetDate && (
              <span className="tag tag-gray">
                {t("requests.quotaBannerReset", { date: resetDate })}
              </span>
            )}
          </div>
        </div>
      )}

      {exceeded && (
        <p className="mt-1 text-subhead text-label-2">{t("requests.quotaBannerBody")}</p>
      )}

      {(hasMovieBar || hasShowBar) && (
        <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {hasMovieBar && quota.movie && quota.movie.limit != null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-caption text-label-2 tabular-nums">
                <span>{t("chat.widgets.moviesQuota")}</span>
                <span>
                  {quota.movie.used}/{quota.movie.limit}
                </span>
              </div>
              <progress
                className={`hub-progress ${
                  quota.movie.exceeded || quota.movie.watchlist_cap_exceeded
                    ? "hub-progress-danger"
                    : quota.movie.used / quota.movie.limit >= 0.8
                      ? "hub-progress-warn"
                      : "hub-progress-ok"
                }`}
                value={Math.min(quota.movie.used, quota.movie.limit)}
                max={quota.movie.limit}
                aria-label={t("requests.quotaBannerMovies", {
                  used: quota.movie.used,
                  limit: quota.movie.limit,
                })}
              />
            </div>
          )}
          {hasShowBar && quota.show && quota.show.limit != null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-caption text-label-2 tabular-nums">
                <span>{t("chat.widgets.showsQuota")}</span>
                <span>
                  {quota.show.used}/{quota.show.limit}
                </span>
              </div>
              <progress
                className={`hub-progress ${
                  quota.show.exceeded || quota.show.watchlist_cap_exceeded
                    ? "hub-progress-danger"
                    : quota.show.used / quota.show.limit >= 0.8
                      ? "hub-progress-warn"
                      : "hub-progress-ok"
                }`}
                value={Math.min(quota.show.used, quota.show.limit)}
                max={quota.show.limit}
                aria-label={t("requests.quotaBannerShows", {
                  used: quota.show.used,
                  limit: quota.show.limit,
                })}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MobileRequestsAlertStrip({
  quota,
  showQuota,
  stuckCount,
  stuckSummary,
  showStuck,
  lang,
  initialExpanded = false,
}: {
  quota: UserQuotaSummary | null;
  showQuota: boolean;
  stuckCount: number;
  stuckSummary: string;
  showStuck: boolean;
  lang: "el" | "en";
  initialExpanded?: boolean;
}) {
  const { t } = useTranslation();
  const { owner_name: owner, discord_invite_url: discordInvite } = useAppConfig();
  const [expanded, setExpanded] = useState(initialExpanded);
  const panelId = useId();

  const hasQuota = showQuota && Boolean(quota);
  const hasStuck = showStuck && stuckCount > 0;

  if (!hasStuck && !hasQuota) return null;

  // Stuck downloads always take priority on mobile because they need an owner report.
  if (hasStuck) {
    const hasSecondaryDiscord = Boolean(discordInvite);
    const hasDisclosure = hasQuota || hasSecondaryDiscord;
    const quotaTitle = quota?.any_exceeded
      ? t("requests.quotaBannerTitle")
      : t("requests.quotaMeterTitle");
    const quotaCompact = quota ? formatQuotaCompactSummary(quota, t) : null;
    const disclosureLabel = hasQuota
      ? t("requests.mobileAlert.secondaryNotice", {
          count: 1,
          summary: quotaTitle,
        })
      : t("requests.mobileAlert.moreContactOptions", { owner });

    return (
      <section
        aria-label={t("requests.mobileAlert.regionLabel")}
        className="mb-4 overflow-hidden rounded-card bg-surface ring-1 ring-inset ring-warning/25 animate-fade-down sm:hidden"
      >
        <div className="space-y-3 p-3.5">
          <div className="flex items-start gap-3">
            <span className="icon-tile tile-amber">
              <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <h2 className="text-subhead font-semibold leading-snug text-label">
                  {t("status.stuck.bannerTitle", { count: stuckCount })}
                </h2>
                <StuckBadge className="shrink-0" />
              </div>
              <p
                className={`mt-0.5 text-footnote leading-snug text-label-2 ${
                  !expanded && hasDisclosure ? "line-clamp-2" : ""
                }`}
              >
                {t("status.stuck.bannerBlurb", { owner })}
              </p>
            </div>
          </div>
          <ContactOwnerActions
            summary={stuckSummary}
            compact
            mode={hasQuota && hasSecondaryDiscord ? "all" : "primary"}
          />
        </div>

        {hasDisclosure && (
          <div className="border-t border-sep">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded((v) => !v)}
              className="row-press flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left focus-visible:outline-offset-[-2px]"
            >
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <span
                  aria-hidden="true"
                  className={`mt-[0.45em] h-1.5 w-1.5 shrink-0 rounded-full ${
                    quota?.any_exceeded ? "bg-warning" : "bg-accent"
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block whitespace-normal break-words text-caption font-medium leading-snug text-label">
                    {disclosureLabel}
                  </span>
                  {hasQuota && quotaCompact && (
                    <span className="mt-0.5 block text-caption leading-snug text-label-2 tabular-nums">
                      {quotaCompact}
                    </span>
                  )}
                </span>
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-label-3 transition-transform duration-300 ease-spring ${
                  expanded ? "rotate-180" : ""
                }`}
              />
            </button>

            <div
              id={panelId}
              aria-hidden={!expanded}
              className={`grid transition-[grid-template-rows,opacity] duration-300 ease-spring ${
                expanded ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0"
              }`}
            >
              <div className="overflow-hidden">
                <div className="space-y-3 border-t border-sep px-3.5 pb-3.5 pt-3">
                  {!hasQuota && hasSecondaryDiscord && (
                    <ContactOwnerActions summary={stuckSummary} compact mode="secondary" />
                  )}
                  {hasQuota && quota && <QuotaMeterDetails quota={quota} lang={lang} hideTitle />}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    );
  }

  // Quota-only compact collapsible strip on mobile.
  if (!quota) return null;
  const exceeded = Boolean(quota.any_exceeded);
  const compactCounts = formatQuotaCompactSummary(quota, t);
  const quotaTitle = exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle");

  return (
    <section
      aria-label={quotaTitle}
      className={`mb-4 overflow-hidden rounded-card bg-surface animate-fade-down sm:hidden ${
        exceeded ? "ring-1 ring-inset ring-warning/25" : ""
      }`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((v) => !v)}
        className="row-press flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left focus-visible:outline-offset-[-2px]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          {exceeded && (
            <span className="icon-tile tile-amber shrink-0">
              <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block whitespace-normal break-words text-subhead font-semibold leading-snug text-label">
              {quotaTitle}
            </span>
            {compactCounts && (
              <span className="block whitespace-normal break-words text-caption leading-snug text-label-2 tabular-nums">
                {compactCounts}
              </span>
            )}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {exceeded && (
            <span className="tag tag-amber">{t("requests.mobileAlert.quotaExceededTag")}</span>
          )}
          <ChevronDown
            className={`h-4 w-4 text-label-3 transition-transform duration-300 ease-spring ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </span>
      </button>

      <div
        id={panelId}
        aria-hidden={!expanded}
        className={`grid transition-[grid-template-rows,opacity] duration-300 ease-spring ${
          expanded ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden">
          <div className="border-t border-sep px-3.5 pb-3.5 pt-3">
            <QuotaMeterDetails quota={quota} lang={lang} hideTitle />
          </div>
        </div>
      </div>
    </section>
  );
}

function QuotaMeterBanner({
  quota,
  lang,
}: {
  quota: UserQuotaSummary;
  lang: "el" | "en";
}) {
  const { t } = useTranslation();
  const exceeded = Boolean(quota.any_exceeded);

  return (
    <section
      aria-label={exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle")}
      className={`mb-4 rounded-card bg-surface animate-fade-down ${
        exceeded
          ? "p-4 ring-1 ring-inset ring-warning/25 sm:p-5"
          : "px-4 py-3.5"
      }`}
    >
      <div className="flex items-start gap-3">
        {exceeded && (
          <span className="icon-tile tile-amber">
            <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
        )}
        <QuotaMeterDetails quota={quota} lang={lang} headingAs="h2" />
      </div>
    </section>
  );
}
