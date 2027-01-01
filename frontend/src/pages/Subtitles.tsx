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
import type { ParseKeys, TFunction } from "i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import {
  api,
  ApiError,
  isAbortError,
  NetworkError,
  peekApiCache,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  searchSubtitleTitlesCacheKey,
  subscribeApiCache,
  subtitleLookupCacheKey,
  type ServiceHealthMeta,
  type SubtitleCandidate,
  type SubtitleLookup,
  type SubtitleRequestItem,
  type SubtitleThroughput,
} from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import { useOfflineActionGuard } from "../hooks/useOfflineActionGuard";
import { useSnapshotSavedAt } from "../hooks/useSnapshotSavedAt";
import { readOfflineApiSavedAt, readOfflineApiSnapshot } from "../utils/offlineStore";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ClockIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  SearchIcon,
  SendIcon,
  Spinner,
  SubtitlesIcon,
  XIcon,
} from "../components/Icons";
import { AnimatedProgress, StaggerItem } from "../components/Motion";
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
import { SnapshotFreshnessNotice } from "../components/SnapshotFreshnessNotice";
import { excludeMaintenanceFromDegraded, formatServiceNames } from "../utils/maintenanceDegraded";
import { useReportIssue } from "../components/Layout";
import { BarButton, NavBar } from "../components/NavBar";
import { Poster } from "../components/Poster";
import { FilterStripSkeleton } from "../components/FilterStripSkeleton";
import { RequestCardSkeleton, SearchRowsSkeleton } from "../components/MediaSkeletons";
import { RowsSkeleton } from "../components/RowsSkeleton";
import { RecentWatchedSkeleton } from "./subtitles/RecentWatchedSkeleton";
import {
  QUIET_TONE,
  StateBadge,
  TONE,
  WORKING_TONE,
  episodeLabel,
  redoable,
} from "./subtitles/subtitleBadges";
import { PullToRefresh } from "../components/PullToRefresh";
import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { haptic } from "../utils/haptics";
import type { ToastDiagnostic } from "../components/Toast";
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
import { usePolling } from "../hooks/usePolling";
import { useTabReselect } from "../hooks/useTabReselect";
import { useTransitionFocus } from "../hooks/useTransitionFocus";

// Lazy-load the library search candidates and season/episode picker so the default
// /subtitles requests view renders without downloading picker rows until needed.
const LazySubtitleLibraryPicker = lazy(() => import("./subtitles/SubtitleLibraryPicker"));

function prefetchSubtitlePicker() {
  void import("./subtitles/SubtitleLibraryPicker").catch(() => {
    /* Chunk load failures are surfaced by ChunkErrorBoundary with a retry control. */
  });
}

// A request in flight moves every few minutes per episode; nothing moving
// means the list only changes when the user acts.
const ACTIVE_POLL_MS = 15_000;
const IDLE_POLL_MS = 60_000;

type MySubtitles = Awaited<ReturnType<typeof api.mySubtitles>>;
type RecentSubtitles = Awaited<ReturnType<typeof api.recentSubtitles>>;
type SubtitleSearch = Awaited<ReturnType<typeof api.searchSubtitleTitles>>;
/** A season number, or the whole show. */
type Scope = number | "all";
type RequestFilter = "all" | "in_progress" | "completed" | "failed";

const ACTIVE_STATUSES = new Set(["in_progress", "queued", "extracting", "translating", "paused"]);
const RETRYABLE_FAILURE_STATUSES = new Set(["failed", "errored", "unavailable", "partial"]);
const PROBLEM_STATUSES = new Set([...RETRYABLE_FAILURE_STATUSES, "paused"]);

export function isRetryableFailureStatus(status: string): boolean {
  return RETRYABLE_FAILURE_STATUSES.has(status);
}

export interface ResolvedSubtitleError {
  message: string;
  diagnostic?: ToastDiagnostic;
}

/**
 * Resolve typed timeout, network, Omnisub refusal (`{ detail: { code, message } }`),
 * and structured `ApiError.errorCode` failures into a localized user-facing message
 * plus optional admin diagnostic metadata. Never surfaces raw English `ApiError.detail`
 * strings when `errorCode` is absent or unknown.
 */
export function resolveSubtitleError(
  err: unknown,
  t: TFunction,
  fallback: string,
): ResolvedSubtitleError {
  if (err instanceof RequestTimeoutError) {
    const message = t("common.requestTimeout");
    return {
      message,
      diagnostic: { detail: message },
    };
  }
  if (err instanceof NetworkError) {
    const message = t("common.offlineBanner");
    return {
      message,
      diagnostic: { detail: message },
    };
  }
  if (err instanceof ApiError) {
    if (err.detail && typeof err.detail === "object") {
      const detailObj = err.detail as { code?: unknown; message?: unknown };
      const message =
        typeof detailObj.message === "string" && detailObj.message.trim()
          ? detailObj.message
          : undefined;
      const code =
        err.errorCode?.trim() ||
        (typeof detailObj.code === "string" && detailObj.code.trim()
          ? detailObj.code.trim()
          : undefined);
      if (message) {
        return {
          message,
          diagnostic: { code: code ?? err.status },
        };
      }
    }
    const errorCode = err.errorCode?.trim() || undefined;
    if (errorCode) {
      return {
        message: resolveApiErrorCodeMessage(
          errorCode,
          err.retryAfterSeconds,
          t,
          "subtitles.errors",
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
  return {
    message: fallback,
    diagnostic: undefined,
  };
}

/** Localized primary message only (see `resolveSubtitleError` for the diagnostic split). */
export function resolveSubtitleErrorMessage(
  err: unknown,
  t: TFunction,
  fallback: string,
): string {
  return resolveSubtitleError(err, t, fallback).message;
}

const SUBTITLE_REASON_CODE_RE = /^[a-z][a-z0-9_]*$/;

/**
 * Localize known Omnisub machine reason codes (e.g. `image_subtitles_only`) via
 * `subtitles.reason.*`, falling back to the trimmed original string for unknown
 * codes or free-form diagnostic text.
 */
export function formatSubtitleReason(value: string, t: TFunction): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!SUBTITLE_REASON_CODE_RE.test(trimmed)) return trimmed;
  return t(`subtitles.reason.${trimmed}`, { defaultValue: trimmed });
}

/** Known Omnisub / hub reason codes mapped onto existing EN/EL catalog keys. */
export const SUBTITLE_REASON_KEYS: Readonly<Record<string, ParseKeys>> = {
  image_subtitles_only: "subtitles.reason.image_subtitles_only",
  no_subtitles: "subtitles.reason.no_subtitles",
  no_subs: "subtitles.reason.no_subtitles",
  no_source_language: "subtitles.reason.no_source_language",
  no_english: "subtitles.reason.no_source_language",
  no_english_subs: "subtitles.reason.no_source_language",
  no_english_subtitles: "subtitles.reason.no_source_language",
  media_unreachable: "subtitles.reason.media_unreachable",
  media_not_found: "subtitles.reason.media_unreachable",
  file_not_found: "subtitles.reason.media_unreachable",
  ffmpeg_unavailable: "subtitles.reason.ffmpeg_unavailable",
  probe_failed: "subtitles.reason.probe_failed",
  embedded_text: "subtitles.reason.embedded_text",
  embedded_image: "subtitles.reason.embedded_image",
  daily_quota: "subtitles.reason.daily_quota",
  daily_limit: "subtitles.reason.daily_quota",
  quota: "subtitles.reason.daily_quota",
  quota_exceeded: "subtitles.reason.daily_quota",
  postponed: "subtitles.reason.postponed",
  cancelled: "subtitles.status.cancelled",
  stopped: "subtitles.waitStopped",
  timeout: "common.requestTimeout",
  timed_out: "common.requestTimeout",
  rate_limited: "chat.errors.confirm_rate_limited",
  rate_limit: "chat.errors.confirm_rate_limited",
  too_many_requests: "chat.errors.confirm_rate_limited",
  not_found: "chat.errors.subtitle_request_not_found",
  request_not_found: "chat.errors.subtitle_request_not_found",
  not_in_library: "requests.errors.title_not_found",
  title_not_found: "requests.errors.title_not_found",
  no_episodes: "subtitles.noDownloadedEpisodes",
  nothing_to_do: "subtitles.nothingMissing",
  not_configured: "subtitles.notConfigured",
  maintenance: "subtitles.errors.service_in_maintenance",
  service_in_maintenance: "subtitles.errors.service_in_maintenance",
  unavailable: "subtitles.errors.service_temporarily_unavailable",
  service_unavailable: "subtitles.errors.service_temporarily_unavailable",
  service_temporarily_unavailable: "subtitles.errors.service_temporarily_unavailable",
  circuit_breaker_open: "subtitles.errors.service_temporarily_unavailable",
  unreachable: "subtitles.errors.upstream_unavailable",
  connection_error: "subtitles.errors.upstream_unavailable",
  upstream_unavailable: "subtitles.errors.upstream_unavailable",
};

const REASON_CODE_PREFIX = /^(?:omnisub|subtitles?|unavailable|error)_/;
const EMBEDDED_CODE = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/gi;

function reasonKeyForCode(code: string): ParseKeys | null {
  let current = code.trim().toLowerCase().replace(/[:.\-]+/g, "_");
  for (;;) {
    if (Object.prototype.hasOwnProperty.call(SUBTITLE_REASON_KEYS, current)) {
      return SUBTITLE_REASON_KEYS[current];
    }
    const stripped = current.replace(REASON_CODE_PREFIX, "");
    if (stripped === current) break;
    current = stripped;
  }
  if (/(?:^|_)(?:timeout|timed_out)$/.test(current)) return SUBTITLE_REASON_KEYS.timeout;
  if (/(?:^|_)rate_limit(?:ed)?$/.test(current)) return SUBTITLE_REASON_KEYS.rate_limited;
  if (/(?:^|_)unreachable$/.test(current)) return SUBTITLE_REASON_KEYS.unreachable;
  return null;
}

/** Localized text for a known reason code, or null when the code is not recognised. */
export function resolveSubtitleReason(
  code: string | null | undefined,
  t: TFunction,
): string | null {
  if (!code?.trim()) return null;
  const key = reasonKeyForCode(code);
  return key ? t(key) : null;
}

/**
 * Turn an error reported for a request into something a person can read.
 * Known codes are localized (also when embedded in a longer message), readable
 * sentences are kept, and unknown machine codes become a generic message.
 */
export function describeSubtitleError(
  raw: string | null | undefined,
  t: TFunction,
): string | null {
  const text = raw?.trim();
  if (!text) return null;
  const known = resolveSubtitleReason(text, t);
  if (known) return known;
  const embedded = text.match(EMBEDDED_CODE) ?? [];
  for (const code of embedded) {
    const localized = resolveSubtitleReason(code, t);
    if (localized) return localized;
  }
  if (embedded.length > 0 || !/\s/.test(text)) return t("common.error");
  return text;
}

type EpisodeError = Pick<SubtitleRequestItem["episodes"][number], "state" | "detail" | "error">;

/** An episode's `detail` code localizes better than the English sentence built from it. */
function describeEpisodeError(episode: EpisodeError, t: TFunction): string | null {
  return resolveSubtitleReason(episode.detail, t) ?? describeSubtitleError(episode.error, t);
}

/** The one line a request card shows about what went wrong, or null. */
export function resolveRequestError(
  request: Pick<SubtitleRequestItem, "error" | "episodes" | "throughput">,
  t: TFunction,
): string | null {
  if (request.error) {
    // The backend repeats the queue note here in English; WaitNote localizes it.
    if (request.throughput?.reason) return null;
    const source = request.episodes.find((e) => e.error === request.error);
    return source ? describeEpisodeError(source, t) : describeSubtitleError(request.error, t);
  }
  for (const episode of request.episodes) {
    if (episode.error) return describeEpisodeError(episode, t);
    if (isHardFailureStatus(episode.state) && episode.detail) {
      return describeSubtitleError(episode.detail, t);
    }
  }
  return null;
}

function isHardFailureStatus(status: string): boolean {
  return status !== "partial" && isRetryableFailureStatus(status);
}

/** In-memory data first; when offline, the snapshot saved on this device. */
export function readCachedView<T>(path: string, offline: boolean): T | null {
  return peekApiCache<T>(path) ?? (offline ? (readOfflineApiSnapshot<T>(path)?.data ?? null) : null);
}

/** Request id from `?request=12`, `?id=12`, `#request-12` or `#12`, else null. */
export function parseSubtitleRequestLink(params: URLSearchParams, hash: string): number | null {
  const raw =
    params.get("request") ?? params.get("id") ?? hash.replace(/^#(?:request[-=])?/, "");
  if (!/^\d+$/.test(raw.trim())) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const clockTimeFormatters = new Map<string, Intl.DateTimeFormat>();

/** "14:00", or "Tue 14:00" when it is not today, in the device's own time. */
export function clockTime(iso: string, language: string): string {
  const when = new Date(iso);
  const today = new Date().toDateString() === when.toDateString();
  const locale = language.startsWith("el") ? "el-GR" : "en-GB";
  const key = `${locale}:${today ? "today" : "weekday"}`;
  let fmt = clockTimeFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(today ? {} : { weekday: "short" }),
    });
    clockTimeFormatters.set(key, fmt);
  }
  return fmt.format(when);
}

function normalizeTitleMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function pickBestSubtitleCandidate(
  candidates: SubtitleCandidate[],
  title: string,
  mediaType?: string | null,
  year?: number | null,
): SubtitleCandidate | null {
  if (candidates.length === 0) return null;
  const targetNorm = normalizeTitleMatch(title);
  const typeFiltered = mediaType
    ? candidates.filter((c) => c.media_type === (mediaType === "movie" ? "movie" : "show"))
    : candidates;
  const pool = typeFiltered.length > 0 ? typeFiltered : candidates;
  const exactYear = pool.find(
    (c) =>
      normalizeTitleMatch(c.title) === targetNorm &&
      (year == null || c.year == null || Math.abs(c.year - year) <= 1),
  );
  if (exactYear) return exactYear;
  return pool.find((c) => normalizeTitleMatch(c.title) === targetNorm) ?? pool[0] ?? null;
}

export default function SubtitlesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, sessionExpired } = useAuth();
  const recentOfflineGuard = useOfflineActionGuard({ hintKey: "subtitles.recentOfflineHint" });
  const sheetOfflineGuard = useOfflineActionGuard();
  const offline = sheetOfflineGuard.offline;
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const isAdmin = user?.role === "admin";
  const { owner_name: owner } = useAppConfig();

  const [initialCache] = useState(() => ({
    mine: readCachedView<MySubtitles>("/subtitles/me", offline),
    recent: readCachedView<RecentSubtitles>("/subtitles/recent", offline),
  }));
  const [mineSnapshotAt, noteMineSnapshot] = useSnapshotSavedAt(
    () => readOfflineApiSavedAt("/subtitles/me"),
  );
  const [mine, setMine] = useState<MySubtitles | null>(initialCache.mine);
  const [mineError, setMineError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [requestFilter, setRequestFilter] = useState<RequestFilter>("all");
  const [retryingId, setRetryingId] = useState<number | null>(null);

  const [hasQuery, setHasQuery] = useState(false);
  const [committedQuery, setCommittedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNonce, setSearchNonce] = useState(0);
  const [hasSearched, setHasSearched] = useState(false);
  const [candidates, setCandidates] = useState<SubtitleCandidate[]>([]);
  const [searchDegraded, setSearchDegraded] = useState<Record<string, string>>({});
  const [searchMaintenance, setSearchMaintenance] = useState<string[]>([]);

  const [selected, setSelected] = useState<SubtitleCandidate | null>(null);
  const [scope, setScope] = useState<Scope | null>(null);
  const [lookup, setLookup] = useState<SubtitleLookup | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  // Bumped after a request so the episode list re-reads its new states.
  const [lookupNonce, setLookupNonce] = useState(0);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [pickedSeasons, setPickedSeasons] = useState<Set<number>>(new Set());
  // "Translate again" mode: existing Greek subtitles are the ones to pick.
  const [redo, setRedo] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const { showToast, dismissToast } = useToast();
  const { announce } = useLiveAnnouncer();
  const [recentItems, setRecentItems] = useState<SubtitleCandidate[]>(
    () => initialCache.recent?.items ?? [],
  );
  const [recentDegraded, setRecentDegraded] = useState<Record<string, string>>(
    () => initialCache.recent?.degraded ?? {},
  );
  const [recentMaintenance, setRecentMaintenance] = useState<string[]>(
    () => initialCache.recent?.maintenance ?? [],
  );
  const [recentLoading, setRecentLoading] = useState(() => initialCache.recent === null);
  const [recentRetrying, setRecentRetrying] = useState(false);
  const [mineRetrying, setMineRetrying] = useState(false);
  const mineRetrySeqRef = useRef(0);

  const [cancelTarget, setCancelTarget] = useState<SubtitleRequestItem | null>(null);
  const [hasOpenedCancel, setHasOpenedCancel] = useState(false);

  useEffect(() => {
    if (cancelTarget !== null) setHasOpenedCancel(true);
  }, [cancelTarget]);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const { openReportIssue } = useReportIssue();

  const searchSeqRef = useRef(0);
  const lookupSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const handledParamRef = useRef<string | null>(null);
  const skipNextDebounceRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<DebouncedSearchInputHandle>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const candidateButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastSelectedKeyRef = useRef<string | null>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();
  const selectedRef = useRef<SubtitleCandidate | null>(selected);
  selectedRef.current = selected;
  const lookupRef = useRef<SubtitleLookup | null>(lookup);
  lookupRef.current = lookup;

  const lastMineRef = useRef<MySubtitles | null>(mine);

  useEffect(() => {
    const unsubMine = subscribeApiCache<MySubtitles>("/subtitles/me", (data) => {
      if (!data) {
        lastMineRef.current = null;
        return;
      }
      lastMineRef.current = data;
      setMine(data);
      setMineError(null);
    });
    const unsubRecent = subscribeApiCache<{ items: SubtitleCandidate[] } & ServiceHealthMeta>(
      "/subtitles/recent",
      (data) => {
        if (!data) return;
        setRecentItems(data.items ?? []);
        setRecentDegraded(data.degraded ?? {});
        setRecentMaintenance(data.maintenance ?? []);
        setRecentLoading(false);
      },
    );
    return () => {
      unsubMine();
      unsubRecent();
    };
  }, []);

  const fetchMine = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    const retrySeq = force ? ++mineRetrySeqRef.current : 0;
    if (force) setMineRetrying(true);
    try {
      const res = await api.mySubtitles(
        force ? { force: true } : signal ? { signal, revalidate: "await" } : undefined,
      );
      if (signal?.aborted) return;
      noteMineSnapshot(res);
      if (lastMineRef.current === res) return;
      lastMineRef.current = res;
      setMine(res);
      setMineError(null);
    } catch (err) {
      if (isAbortError(err)) return;
      lastMineRef.current = null;
      setMineError(resolveSubtitleErrorMessage(err, t, t("subtitles.loadFailed")));
    } finally {
      if (force && retrySeq === mineRetrySeqRef.current) {
        setMineRetrying(false);
      }
    }
  }, [t, noteMineSnapshot]);

  // Connection lost before anything loaded: show what this device saved earlier.
  useEffect(() => {
    if (!offline) return;
    const savedMine = readCachedView<MySubtitles>("/subtitles/me", true);
    if (savedMine) setMine((current) => current ?? savedMine);
    const savedRecent = readCachedView<RecentSubtitles>("/subtitles/recent", true);
    if (savedRecent?.items?.length) {
      setRecentItems((current) => (current.length > 0 ? current : savedRecent.items));
    }
  }, [offline]);

  const allRequests = useMemo(() => mine?.requests ?? [], [mine]);
  const { countInProgress, countCompleted, countFailed } = useMemo(() => {
    let inProgress = 0;
    let completed = 0;
    let failed = 0;
    for (const r of allRequests) {
      if (ACTIVE_STATUSES.has(r.status)) inProgress++;
      else if (r.status === "completed" || r.status === "complete" || r.status === "partial") completed++;
      else if (r.status === "failed" || r.status === "errored" || r.status === "unavailable") failed++;
    }
    return { countInProgress: inProgress, countCompleted: completed, countFailed: failed };
  }, [allRequests]);

  const hasActive = countInProgress > 0;
  usePolling(fetchMine, {
    activeMs: ACTIVE_POLL_MS,
    idleMs: IDLE_POLL_MS,
    isActive: hasActive,
    enabled: !sessionExpired,
  });

  const fetchLookup = useCallback(
    async (
      target: SubtitleCandidate,
      targetScope: Scope | null,
      options?: { preserveExisting?: boolean; force?: boolean },
    ) => {
      if (target.media_type === "show" && targetScope == null) return;
      const preserveExisting = options?.preserveExisting === true;
      const force = options?.force === true;
      const lookupTarget = {
        media_type: target.media_type,
        title: target.title,
        year: target.year,
        tmdb_id: target.tmdb_id,
        tvdb_id: target.tvdb_id,
        season: target.media_type === "show" && targetScope !== "all" ? targetScope : null,
      };
      const cached = !force
        ? peekApiCache<SubtitleLookup>(subtitleLookupCacheKey(lookupTarget))
        : undefined;
      const hasCached = cached !== undefined;
      const showSkeleton = !hasCached && (!preserveExisting || lookupRef.current === null);
      lookupAbortRef.current?.abort();
      const controller = new AbortController();
      lookupAbortRef.current = controller;
      const seq = ++lookupSeqRef.current;
      if (hasCached) {
        lookupRef.current = cached;
        setLookup(cached);
        setLookupLoading(false);
      } else {
        if (showSkeleton) {
          setLookupLoading(true);
        }
        if (!preserveExisting) {
          lookupRef.current = null;
          setLookup(null);
        }
      }
      setLookupError(null);
      try {
        const res = await api.lookupSubtitles(lookupTarget, {
          signal: controller.signal,
          force,
          revalidate: "await",
        });
        if (seq === lookupSeqRef.current && !controller.signal.aborted) {
          lookupRef.current = res;
          setLookup(res);
          setLookupError(null);
        }
      } catch (err) {
        if (isAbortError(err) || seq !== lookupSeqRef.current) return;
        setLookupError(resolveSubtitleErrorMessage(err, t, t("subtitles.lookupFailed")));
      } finally {
        if (lookupAbortRef.current === controller) {
          lookupAbortRef.current = null;
        }
        if (seq === lookupSeqRef.current && !controller.signal.aborted) {
          setLookupLoading(false);
        }
      }
    },
    [t],
  );

  const refreshActiveView = useCallback(async () => {
    if (selected && (selected.media_type !== "show" || scope != null)) {
      await Promise.all([
        fetchLookup(selected, scope, { preserveExisting: true, force: true }),
        fetchMine(true),
      ]);
      return;
    }
    await fetchMine(true);
  }, [selected, scope, fetchLookup, fetchMine]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    announce(t("common.pullRefreshing", { defaultValue: "Refreshing…" }), "polite");
    try {
      await refreshActiveView();
    } finally {
      setRefreshing(false);
    }
  };

  const configured = mine?.configured ?? true;

  const choose = useCallback((candidate: SubtitleCandidate) => {
    setSelected(candidate);
    setRedo(false);
    const downloaded = candidate.seasons.filter((s) => s.episode_file_count > 0);
    const fallbackScope: Scope =
      candidate.seasons.length === 1 ? candidate.seasons[0].season : "all";
    setScope(
      candidate.media_type === "show"
        ? (downloaded[downloaded.length - 1]?.season ?? fallbackScope)
        : null,
    );
    rootRef.current?.closest<HTMLElement>(".overflow-y-auto")?.scrollTo({ top: 0 });
  }, []);

  // setSearchParams changes identity with every navigation; keep callers stable.
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  const clearDeepLink = useCallback(() => {
    setSearchParamsRef.current(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const key of ["title", "type", "year", "request", "id"]) next.delete(key);
        return next;
      },
      { replace: true },
    );
  }, []);
  const hasTitleLinkRef = useRef(false);
  hasTitleLinkRef.current = Boolean(searchParams.get("title")?.trim());

  useEffect(() => {
    const titleParam = searchParams.get("title")?.trim();
    if (!titleParam) return;
    const typeParam = searchParams.get("type")?.trim() || null;
    const yearRaw = searchParams.get("year")?.trim();
    const yearParam = yearRaw ? Number(yearRaw) : null;
    const paramKey = `${location.key}:${titleParam}:${typeParam ?? ""}:${yearRaw ?? ""}`;
    if (handledParamRef.current === paramKey) return;

    searchInputRef.current?.setValue(titleParam);
    setHasQuery(true);
    setCommittedQuery(titleParam);
    setSelected(null);

    const applyResults = (res: SubtitleSearch) => {
      setSearchError(null);
      setCandidates(res.candidates);
      setSearchDegraded(res.degraded ?? {});
      setSearchMaintenance(res.maintenance ?? []);
      setHasSearched(true);
      const match = pickBestSubtitleCandidate(
        res.candidates,
        titleParam,
        typeParam,
        Number.isFinite(yearParam) ? yearParam : null,
      );
      if (match) {
        choose(match);
      }
      return match !== null;
    };

    const cached = peekApiCache<SubtitleSearch>(searchSubtitleTitlesCacheKey(titleParam));
    if (offline) {
      // Open from cache when possible; otherwise leave the link in the URL so
      // it is followed as soon as the connection is back.
      if (cached && applyResults(cached)) {
        handledParamRef.current = paramKey;
        clearDeepLink();
      }
      return;
    }

    handledParamRef.current = paramKey;
    skipNextDebounceRef.current = titleParam;
    setSearchError(null);
    setSearchDegraded({});
    setSearchMaintenance([]);
    setSearching(cached === undefined);
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;
    let settled = false;
    let disposed = false;

    void api
      .searchSubtitleTitles(titleParam, controller.signal)
      .then((res) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
        applyResults(res);
      })
      .catch((err) => {
        if (isAbortError(err) || seq !== searchSeqRef.current) return;
        setCandidates([]);
        setSearchDegraded({});
        setSearchMaintenance([]);
        setSearchError(resolveSubtitleErrorMessage(err, t, t("subtitles.searchFailed")));
        setHasSearched(true);
      })
      .finally(() => {
        // Left the page or re-running: the URL is no longer ours to rewrite.
        if (disposed) return;
        settled = true;
        if (searchAbortRef.current === controller) {
          searchAbortRef.current = null;
        }
        if (seq === searchSeqRef.current && !controller.signal.aborted) setSearching(false);
        clearDeepLink();
      });
    return () => {
      disposed = true;
      if (!settled) handledParamRef.current = null;
      controller.abort();
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    };
  }, [searchParams, location.key, choose, clearDeepLink, offline, t]);

  const fetchRecent = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    if (force) setRecentRetrying(true);
    try {
      const res = await api.recentSubtitles(force || signal ? { force, signal } : undefined);
      if (signal?.aborted) return;
      setRecentItems(res.items ?? []);
      setRecentDegraded(res.degraded ?? {});
      setRecentMaintenance(res.maintenance ?? []);
    } catch (err) {
      if (isAbortError(err)) return;
      /* Recent watched quick-pick is supplementary. */
    } finally {
      if (!signal?.aborted) setRecentLoading(false);
      if (force) setRecentRetrying(false);
    }
  }, []);

  useEffect(() => {
    // Offline keeps what is already on screen; reconnecting loads it again.
    if (!configured || offline) {
      setRecentLoading(false);
      return;
    }
    const controller = new AbortController();
    void fetchRecent(controller.signal);
    return () => {
      controller.abort();
    };
  }, [configured, offline, fetchRecent]);

  // Library search: only titles the server actually has (debounced 400 ms in DebouncedSearchInput).
  const lastSearchNonceRef = useRef(searchNonce);
  useEffect(() => {
    const isForcedRetry = searchNonce !== lastSearchNonceRef.current;
    lastSearchNonceRef.current = searchNonce;
    const trimmed = committedQuery.trim();
    if (!trimmed || !configured || offline) {
      if (configured && !offline && skipNextDebounceRef.current) {
        return;
      }
      skipNextDebounceRef.current = null;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      searchSeqRef.current++;
      setCandidates([]);
      setSearchDegraded({});
      setSearchMaintenance([]);
      setHasSearched(false);
      setSearchError(null);
      setSearching(false);
      return;
    }
    if (skipNextDebounceRef.current === trimmed) {
      skipNextDebounceRef.current = null;
      return;
    }
    const controller = new AbortController();
    searchAbortRef.current?.abort();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;
    const cached = !isForcedRetry
      ? peekApiCache<SubtitleSearch>(searchSubtitleTitlesCacheKey(trimmed))
      : undefined;
    setSearchError(null);
    if (cached) {
      setCandidates(cached.candidates);
      setSearchDegraded(cached.degraded ?? {});
      setSearchMaintenance(cached.maintenance ?? []);
      setHasSearched(true);
      setSearching(false);
    } else {
      // A new query must not show the previous one's results. A retry of the
      // same query keeps them until the answer arrives.
      if (!isForcedRetry) {
        setCandidates([]);
        setSearchDegraded({});
        setSearchMaintenance([]);
      }
      setSearching(true);
    }
    void api
      .searchSubtitleTitles(trimmed, {
        signal: controller.signal,
        force: isForcedRetry,
        revalidate: "await",
      })
      .then((res) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
        setSearchError(null);
        setCandidates(res.candidates);
        setSearchDegraded(res.degraded ?? {});
        setSearchMaintenance(res.maintenance ?? []);
      })
      .catch((err) => {
        if (isAbortError(err) || seq !== searchSeqRef.current) return;
        // Results already on screen stay; the picker shows the error above them.
        setSearchError(resolveSubtitleErrorMessage(err, t, t("subtitles.searchFailed")));
      })
      .finally(() => {
        if (searchAbortRef.current === controller) {
          searchAbortRef.current = null;
        }
        if (seq === searchSeqRef.current && !controller.signal.aborted) {
          setHasSearched(true);
          setSearching(false);
        }
      });
    return () => {
      controller.abort();
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    };
  }, [committedQuery, configured, offline, searchNonce, t]);

  const isShow = selected?.media_type === "show";
  const isWhole = isShow && scope === "all";

  // Per-episode state for the chosen title: one season at a time for shows,
  // or the per-season overview for "Whole series".
  const lastLookupNonceRef = useRef(lookupNonce);
  useEffect(() => {
    const isForcedRetry = lookupNonce !== lastLookupNonceRef.current;
    lastLookupNonceRef.current = lookupNonce;
    if (!selected || (selected.media_type === "show" && scope == null)) return;
    void fetchLookup(selected, scope, isForcedRetry ? { force: true } : undefined);
    return () => {
      lookupAbortRef.current?.abort();
      lookupAbortRef.current = null;
    };
  }, [selected, scope, lookupNonce, fetchLookup]);

  // A lookup that failed while offline is asked again once the connection is back.
  const wasOfflineRef = useRef(offline);
  useEffect(() => {
    const reconnected = wasOfflineRef.current && !offline;
    wasOfflineRef.current = offline;
    if (reconnected && lookupError) setLookupNonce((n) => n + 1);
  }, [offline, lookupError]);

  const episodes = useMemo(() => lookup?.episodes ?? [], [lookup]);
  const requestable = useMemo(
    () => episodes.filter((e) => e.state === "requestable"),
    [episodes],
  );
  const redoCandidates = useMemo(() => episodes.filter(redoable), [episodes]);
  const seasons = useMemo(() => (isWhole ? (lookup?.seasons ?? []) : []), [isWhole, lookup]);
  const workSeasons = useMemo(
    () =>
      seasons.filter((s) =>
        redo ? s.downloaded > 0 : Math.max(0, s.downloaded - s.with_subtitle) > 0,
      ),
    [seasons, redo],
  );
  useEffect(() => {
    setPickedSeasons(new Set(workSeasons.map((s) => s.season)));
  }, [workSeasons]);

  const { missingInShow, greekInShow, downloadedInShow } = useMemo(() => {
    let missing = 0;
    let greek = 0;
    let downloaded = 0;
    for (const s of seasons) {
      missing += Math.max(0, s.downloaded - s.with_subtitle);
      greek += s.with_subtitle;
      downloaded += s.downloaded;
    }
    return { missingInShow: missing, greekInShow: greek, downloadedInShow: downloaded };
  }, [seasons]);
  const selectedSeasonEpisodes = useMemo(
    () =>
      seasons
        .filter((s) => pickedSeasons.has(s.season))
        .reduce((n, s) => n + (redo ? s.downloaded : Math.max(0, s.downloaded - s.with_subtitle)), 0),
    [seasons, pickedSeasons, redo],
  );
  const allWorkSeasonsSelected =
    workSeasons.length > 0 && pickedSeasons.size === workSeasons.length;

  // Everything that can be picked is picked to start with; the mode decides which.
  const pickable = useMemo(
    () => (redo ? redoCandidates : requestable),
    [redo, redoCandidates, requestable],
  );
  useEffect(() => {
    setPicked(new Set(pickable.filter((e) => e.episode != null).map((e) => e.episode as number)));
  }, [pickable]);

  const canOfferRedo = isWhole ? greekInShow > 0 : redoCandidates.length > 0;
  const hasWork = isWhole
    ? redo ? downloadedInShow > 0 : missingInShow > 0
    : redo ? redoCandidates.length > 0 : requestable.length > 0;
  const selectionCount = isWhole
    ? selectedSeasonEpisodes
    : isShow
      ? picked.size
      : hasWork ? 1 : 0;

  const chooseFromUi = useCallback(
    (candidate: SubtitleCandidate) => {
      if (offlineRef.current) return;
      captureTrigger();
      lastSelectedKeyRef.current = candidate.key;
      choose(candidate);
      scheduleFocus(backButtonRef);
    },
    [captureTrigger, choose, scheduleFocus],
  );

  const closeSelection = () => {
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    lookupSeqRef.current++;
    const wasSelected = selectedRef.current !== null;
    const lastKey = lastSelectedKeyRef.current;
    if (wasSelected) {
      captureTrigger();
    }
    if (!committedQuery.trim()) {
      setHasQuery(false);
    }
    setSelected(null);
    lookupRef.current = null;
    setLookup(null);
    setLookupError(null);
    setLookupLoading(false);
    setRedo(false);
    if (wasSelected) {
      scheduleFocus([
        () => (lastKey ? candidateButtonRefs.current.get(lastKey) ?? null : null),
        searchInputRef,
      ]);
    }
  };
  const closeSelectionRef = useRef(closeSelection);
  closeSelectionRef.current = closeSelection;

  const closeSelectionIfOpen = useCallback(() => {
    if (selectedRef.current !== null) {
      closeSelectionRef.current();
    }
  }, []);

  const handleHasQueryChange = useCallback((nextHasQuery: boolean) => {
    setHasQuery(nextHasQuery);
  }, []);

  const handleCommitQuery = useCallback((nextQuery: string) => {
    setCommittedQuery(nextQuery);
  }, []);

  const handleClearSearch = useCallback(() => {
    captureTrigger();
    searchInputRef.current?.setValue("");
    setHasQuery(false);
    setCommittedQuery("");
    closeSelectionRef.current();
    // Drop a link still waiting for the connection, or it would reopen later.
    if (hasTitleLinkRef.current) clearDeepLink();
    scheduleFocus(searchInputRef);
  }, [captureTrigger, clearDeepLink, scheduleFocus]);

  const pickScope = useCallback((next: Scope) => {
    setScope(next);
    setRedo(false);
  }, []);

  // Tapping the Subtitles tab again returns to the list.
  useTabReselect("/subtitles", closeSelection);

  const togglePick = useCallback((episode: number) => {
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(episode)) next.delete(episode);
      else next.add(episode);
      return next;
    });
  }, []);

  const toggleSeason = useCallback((season: number) => {
    setPickedSeasons((current) => {
      const next = new Set(current);
      if (next.has(season)) next.delete(season);
      else next.add(season);
      return next;
    });
  }, []);

  const submit = async () => {
    if (!selected || selectionCount === 0 || offlineRef.current) return;
    setSubmitting(true);
    try {
      const chosenSeasons =
        isWhole && !allWorkSeasonsSelected
          ? [...pickedSeasons].sort((a, b) => a - b)
          : null;
      const res = await api.requestSubtitles({
        media_type: selected.media_type,
        title: selected.title,
        year: selected.year,
        tmdb_id: selected.tmdb_id,
        tvdb_id: selected.tvdb_id,
        poster: selected.poster,
        season: isShow && scope !== "all" ? scope : null,
        seasons: chosenSeasons,
        episodes: isShow && scope !== "all" ? [...picked].sort((a, b) => a - b) : null,
        retranslate: redo,
      });
      showToast({
        id: `sub-${Date.now()}`,
        type: "success",
        title: redo ? t("subtitles.redoTitle") : t("subtitles.requestedToast"),
        message: res.message,
      });
      setRedo(false);
      setLookupNonce((n) => n + 1);
      void fetchMine();
    } catch (err) {
      const resolved = resolveSubtitleError(err, t, t("common.error"));
      showToast({
        id: `sub-${Date.now()}`,
        type: "error",
        title: t("subtitles.failedToast"),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const confirmCancel = async () => {
    if (!cancelTarget) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await api.cancelSubtitles(cancelTarget.id);
      if (res.partial) {
        showToast({
          id: `sub-cancel-partial-${Date.now()}`,
          type: "warning",
          title: t("subtitles.partialCancelToast"),
          message: res.message ?? cancelTarget.title,
        });
      } else {
        showToast({
          id: `sub-cancel-${Date.now()}`,
          type: "success",
          title: t("subtitles.cancelledToast"),
          message: cancelTarget.title,
        });
      }
      setCancelTarget(null);
      setLookupNonce((n) => n + 1);
      void fetchMine(true);
    } catch (err) {
      setCancelError(resolveSubtitleErrorMessage(err, t, t("subtitles.cancelFailedToast")));
    } finally {
      setCancelling(false);
    }
  };

  const openReportForRequest = useCallback(
    (req: SubtitleRequestItem) => {
      openReportIssue({
        initialSummary: "",
        description: t("subtitles.reportSubtitle", { title: req.title, owner }),
        placeholder: t("subtitles.reportPlaceholder"),
        successToastTitle: t("subtitles.reportSentToAdmin"),
        context: {
          title: req.title,
          badge: <StateBadge state={req.status} group="status" />,
          error: resolveRequestError(req, t),
        },
        onSubmit: async (summary) => {
          const res = await api.escalateSubtitleRequest(req.id, summary);
          return {
            ok: res.ok,
            message: res.message,
            conversation_id: null,
          };
        },
      });
    },
    [openReportIssue, owner, t],
  );

  // Held from the first tap until the chat opens, so a double tap cannot send
  // the prompt twice. The ref blocks taps that land before the re-render.
  const askingAiRef = useRef(false);
  const [askingAiId, setAskingAiId] = useState<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    askingAiRef.current = false;
    setAskingAiId(null);
    return () => {
      mountedRef.current = false;
    };
  }, [location.key]);

  const askAi = useCallback(
    async (req: SubtitleRequestItem) => {
      if (askingAiRef.current) return;
      askingAiRef.current = true;
      setAskingAiId(req.id);
      const detailed = await resolveAskAiRequest(req, (id) => api.subtitleRequest(id));
      if (!mountedRef.current) return;
      setActionsOpen(false);
      navigate("/", {
        state: {
          prompt: t("subtitles.askAiPrompt", { title: detailed.title }),
          subtitleRequestId: detailed.id,
          subtitleContext: {
            request_id: detailed.id,
            title: detailed.title,
            media_type: detailed.media_type,
            status: detailed.status,
            stage: detailed.stage ?? null,
            error: detailed.error ?? null,
            logs: (detailed.logs ?? []).slice(-15),
          },
        },
      });
    },
    [navigate, t],
  );

  const retryingIdRef = useRef(retryingId);
  retryingIdRef.current = retryingId;

  const retryFailedRequest = useCallback(
    async (req: SubtitleRequestItem) => {
      if (retryingIdRef.current !== null || offlineRef.current) return;
      setRetryingId(req.id);
      dismissToast();
      try {
        const searchRes = await api.searchSubtitleTitles(req.title, { force: true });
        const match = pickBestSubtitleCandidate(
          searchRes.candidates,
          req.title,
          req.media_type,
          req.year,
        );
        if (!match) {
          if (searchRes.maintenance && searchRes.maintenance.length > 0) {
            const services = formatServiceNames(searchRes.maintenance, isAdmin, t);
            showToast({
              id: `sub-retry-maint-${Date.now()}-${req.id}`,
              type: "warning",
              title: t("subtitles.failedToast"),
              message: t("subtitles.retryMaintenanceToast", { services }),
            });
            return;
          }
          if (searchRes.degraded && Object.keys(searchRes.degraded).length > 0) {
            const services = formatServiceNames(searchRes.degraded, isAdmin, t);
            showToast({
              id: `sub-retry-deg-${Date.now()}-${req.id}`,
              type: "error",
              title: t("subtitles.failedToast"),
              message: t("subtitles.retryDegradedToast", { services }),
            });
            return;
          }
          throw new Error(t("subtitles.lookupFailed"));
        }
        const retryEps = await resolveRetryEpisodeNumbers(req, (id) =>
          api.subtitleRequest(id),
        );
        const res = await api.requestSubtitles({
          media_type: match.media_type,
          title: match.title,
          year: match.year,
          tmdb_id: match.tmdb_id,
          tvdb_id: match.tvdb_id,
          poster: match.poster ?? req.poster,
          season: req.whole_show ? null : req.season,
          seasons: req.whole_show && req.seasons.length > 0 ? req.seasons : null,
          episodes: retryEps && retryEps.length > 0 ? retryEps : null,
          retranslate: req.retranslate,
        });
        showToast({
          id: `sub-retry-${Date.now()}-${req.id}`,
          type: "success",
          title: t("subtitles.requestedToast"),
          message: res.message,
        });
        setLookupNonce((n) => n + 1);
        void fetchMine();
      } catch (err) {
        const resolved = resolveSubtitleError(err, t, t("subtitles.lookupFailed"));
        showToast({
          id: `sub-retry-err-${Date.now()}-${req.id}`,
          type: "error",
          title: t("subtitles.failedToast"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        setRetryingId(null);
      }
    },
    [t, fetchMine, isAdmin, showToast, dismissToast],
  );

  const handleRetryRequest = useCallback(
    (req: SubtitleRequestItem) => {
      void retryFailedRequest(req);
    },
    [retryFailedRequest],
  );

  const handleCancelRequest = useCallback((req: SubtitleRequestItem) => {
    setCancelError(null);
    setCancelTarget(req);
  }, []);

  const [actionsTarget, setActionsTarget] = useState<SubtitleRequestItem | null>(null);
  // Kept apart from the target so the sheet keeps its rows while it slides out.
  const [actionsOpen, setActionsOpen] = useState(false);
  const handleOpenCardActions = useCallback((request: SubtitleRequestItem) => {
    setActionsTarget(request);
    setActionsOpen(true);
  }, []);
  const closeCardActions = useCallback(() => setActionsOpen(false), []);

  // ?request=12 / ?id=12 / #request-12 opens that request's actions, from the
  // saved list when it is there and from the server otherwise.
  const linkedRequestId = parseSubtitleRequestLink(searchParams, location.hash);
  const linkedRequest =
    linkedRequestId === null
      ? null
      : (allRequests.find((r) => r.id === linkedRequestId) ?? null);
  const mineLoaded = mine !== null || mineError !== null;
  useEffect(() => {
    if (linkedRequestId === null) return;
    const open = (request: SubtitleRequestItem) => {
      setRequestFilter("all");
      handleOpenCardActions(request);
      clearDeepLink();
    };
    if (linkedRequest) {
      open(linkedRequest);
      return;
    }
    if (offline || !mineLoaded) return;
    const controller = new AbortController();
    void api
      .subtitleRequest(linkedRequestId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) open(res.request);
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        showToast({
          id: `sub-link-${linkedRequestId}`,
          type: "error",
          title: t("subtitles.loadFailed"),
          message: resolveSubtitleErrorMessage(
            err,
            t,
            t("chat.errors.subtitle_request_not_found"),
          ),
        });
        clearDeepLink();
      });
    return () => controller.abort();
  }, [
    linkedRequestId,
    linkedRequest,
    mineLoaded,
    offline,
    handleOpenCardActions,
    clearDeepLink,
    showToast,
    t,
  ]);

  const activeSheetRequest = useMemo(() => {
    if (!actionsTarget) return null;
    return allRequests.find((r) => r.id === actionsTarget.id) ?? actionsTarget;
  }, [actionsTarget, allRequests]);

  const activeSheetIsFailure = Boolean(
    activeSheetRequest && isRetryableFailureStatus(activeSheetRequest.status),
  );
  const activeSheetCanCancel = Boolean(
    activeSheetRequest &&
      (activeSheetRequest.can_cancel ?? ACTIVE_STATUSES.has(activeSheetRequest.status)),
  );

  // Warm the lazy library picker chunk whenever a deep-link title query or selected
  // item is present so navigating directly to /subtitles?title=... resolves quickly.
  const deepLinkTitle = searchParams.get("title");
  useEffect(() => {
    if (selected !== null || Boolean(deepLinkTitle)) {
      prefetchSubtitlePicker();
    }
  }, [selected, deepLinkTitle]);

  const showUnifiedUnconfigured = !configured && mine !== null && allRequests.length === 0;
  const mineMaintenance = useMemo(() => mine?.maintenance ?? [], [mine]);
  const mineDegraded = useMemo(
    () => excludeMaintenanceFromDegraded(mine?.degraded ?? {}, mineMaintenance),
    [mine, mineMaintenance],
  );
  const mineRetryAfter =
    typeof mine?.retry_after === "number" && mine.retry_after > 0 ? mine.retry_after : null;
  const hasMineMaintenance = mineMaintenance.length > 0;
  const hasMineDegraded = Object.keys(mineDegraded).length > 0;
  const mineMaintenanceServices = useMemo(
    () => formatServiceNames(mineMaintenance, isAdmin, t),
    [mineMaintenance, isAdmin, t],
  );
  const mineDegradedServices = useMemo(
    () => formatServiceNames(mineDegraded, isAdmin, t),
    [mineDegraded, isAdmin, t],
  );
  const mineDegradedMessage =
    mineRetryAfter !== null
      ? t("subtitles.requestsDegradedRetryBanner", {
          services: mineDegradedServices,
          seconds: mineRetryAfter,
        })
      : t("subtitles.requestsDegradedBanner", {
          services: mineDegradedServices,
        });
  const mineBanner = resolveStatusBanner({
    hasError: Boolean(mineError),
    errorMessage: mineError,
    hasMaintenance: hasMineMaintenance,
    hasDegraded: hasMineDegraded,
    maintenanceServices: mineMaintenanceServices,
    degradedServices: mineDegradedServices,
    maintenanceMessage: t("subtitles.requestsMaintenanceBanner", {
      services: mineMaintenanceServices,
    }),
    degradedMessage: mineDegradedMessage,
    mixedMessage: t("requests.statusBanner.mixed", {
      maintenance: mineMaintenanceServices,
      degraded: mineDegradedServices,
    }),
    mixedSubmessage: t("requests.statusBanner.showingAvailable"),
  });
  const mineEmptyState = resolveEmptyStatePrecedence({
    hasError: Boolean(mineError),
    maintenance: mineMaintenance,
    degraded: mineDegraded,
  });
  const effectiveSearchDegraded = useMemo(
    () => excludeMaintenanceFromDegraded(searchDegraded, searchMaintenance),
    [searchDegraded, searchMaintenance],
  );
  const hasSearchMaintenance = searchMaintenance.length > 0;
  const hasSearchDegraded = Object.keys(effectiveSearchDegraded).length > 0;
  const searchMaintenanceServices = useMemo(
    () => formatServiceNames(searchMaintenance, isAdmin, t),
    [searchMaintenance, isAdmin, t],
  );
  const searchDegradedServices = useMemo(
    () => formatServiceNames(effectiveSearchDegraded, isAdmin, t),
    [effectiveSearchDegraded, isAdmin, t],
  );
  const effectiveRecentDegraded = useMemo(
    () => excludeMaintenanceFromDegraded(recentDegraded, recentMaintenance),
    [recentDegraded, recentMaintenance],
  );
  const hasRecentMaintenance = recentMaintenance.length > 0;
  const hasRecentDegraded = Object.keys(effectiveRecentDegraded).length > 0;
  const recentMaintenanceServices = useMemo(
    () => formatServiceNames(recentMaintenance, isAdmin, t),
    [recentMaintenance, isAdmin, t],
  );
  const recentDegradedServices = useMemo(
    () => formatServiceNames(effectiveRecentDegraded, isAdmin, t),
    [effectiveRecentDegraded, isAdmin, t],
  );
  const recentBanner = resolveStatusBanner({
    hasMaintenance: hasRecentMaintenance,
    hasDegraded: hasRecentDegraded,
    maintenanceServices: recentMaintenanceServices,
    degradedServices: recentDegradedServices,
    maintenanceMessage: t("requests.statusBanner.maintenance", {
      services: recentMaintenanceServices,
    }),
    maintenanceSubmessage: t("requests.statusBanner.showingAvailable"),
    degradedMessage: t("requests.statusBanner.degraded", {
      services: recentDegradedServices,
    }),
    degradedSubmessage: t("requests.statusBanner.showingAvailable"),
    mixedMessage: t("requests.statusBanner.mixed", {
      maintenance: recentMaintenanceServices,
      degraded: recentDegradedServices,
    }),
    mixedSubmessage: t("requests.statusBanner.showingAvailable"),
  });
  const retrySearch = useCallback(() => {
    skipNextDebounceRef.current = null;
    setSearchNonce((n) => n + 1);
  }, []);

  const filteredRequests = useMemo(() => {
    if (requestFilter === "all") return allRequests;
    return allRequests.filter((r) => {
      if (requestFilter === "in_progress") return ACTIVE_STATUSES.has(r.status);
      if (requestFilter === "completed") {
        return r.status === "completed" || r.status === "complete" || r.status === "partial";
      }
      if (requestFilter === "failed") {
        return r.status === "failed" || r.status === "errored" || r.status === "unavailable";
      }
      return true;
    });
  }, [allRequests, requestFilter]);

  const downloadedSeasons = useMemo(
    () => selected?.seasons.filter((s) => s.episode_file_count > 0) ?? [],
    [selected],
  );
  const submitLabel = isWhole
    ? allWorkSeasonsSelected
      ? redo
        ? t("subtitles.redoShow")
        : t("subtitles.requestShow", { count: missingInShow })
      : redo
        ? t("subtitles.redoSeasons", { count: pickedSeasons.size })
        : t("subtitles.requestSeasons", {
            count: pickedSeasons.size,
            episodes: selectedSeasonEpisodes,
          })
    : isShow
      ? redo
        ? t("subtitles.redoEpisodes", { count: selectionCount })
        : t("subtitles.requestEpisodes", { count: selectionCount })
      : redo
        ? t("subtitles.redoMovie")
        : t("subtitles.requestMovie");
  const redoHint = isWhole
    ? t("subtitles.redoShowHint")
    : isShow
      ? t("subtitles.redoHint")
      : t("subtitles.redoMovieHint");

  const showDockedSubmit = Boolean(selected && !lookupLoading && !lookupError && lookup && hasWork);

  return (
    <div
      ref={rootRef}
      data-no-tab-swipe={selected ? "" : undefined}
      className={selected ? "flex min-h-full flex-col" : "pb-tabbar"}
    >
      <PullToRefresh onRefresh={refreshActiveView} />
      <NavBar
        title={selected ? selected.title : t("subtitles.title")}
        large={!selected}
        back={selected ? { label: t("subtitles.back"), onClick: closeSelection } : undefined}
        backButtonRef={backButtonRef}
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
        {!selected && (
          <>
            <p className="mt-1.5 text-subhead text-label-2">{t("subtitles.blurb")}</p>

            {!configured ? (
              !showUnifiedUnconfigured ? (
                <div role="alert" className="mt-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4">
                  <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                  <p className="text-subhead text-label">{t("subtitles.notConfigured")}</p>
                </div>
              ) : null
            ) : (
              <DebouncedSearchInput
                ref={searchInputRef}
                initialValue={committedQuery}
                searching={searching}
                offline={offline}
                debounceMs={400}
                placeholder={
                  offline ? t("subtitles.offlinePlaceholder") : t("subtitles.searchPlaceholder")
                }
                clearLabel={t("subtitles.clear")}
                className="mt-4"
                onHasQueryChange={handleHasQueryChange}
                onCommitQuery={handleCommitQuery}
                onClear={handleClearSearch}
                onTyping={closeSelectionIfOpen}
                onPrefetch={prefetchSubtitlePicker}
              />
            )}
          </>
        )}
      </NavBar>

      <div
        className={`mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8 ${
          selected
            ? showDockedSubmit
              ? "flex-1 pb-6"
              : "pb-tabbar flex-1"
            : "space-y-8"
        }`}
      >
        {configured && hasQuery && !selected && offline ? (
          <section className="animate-fade-in">
            <EmptyState
              framed
              icon={<SearchIcon className="h-7 w-7" />}
              title={t("subtitles.offlineSearchTitle")}
              blurb={t("subtitles.offlineSearchBlurb")}
              action={
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="btn btn-gray"
                >
                  {t("subtitles.clearSearch")}
                </button>
              }
            />
          </section>
        ) : ((configured && hasQuery && !selected) || Boolean(selected)) && (
          <ChunkErrorBoundary
            resetKey={selected ? `selected:${selected.key}` : "search"}
            title={t("subtitles.loadFailed")}
            onRetry={LazySubtitleLibraryPicker.reset}
          >
            <Suspense
              fallback={selected ? <RowsSkeleton count={4} /> : <SearchRowsSkeleton count={4} />}
            >
              <LazySubtitleLibraryPicker
                configured={configured}
                hasQuery={hasQuery}
                selected={selected}
                candidates={candidates}
                candidateButtonRefs={candidateButtonRefs}
                hasSearched={hasSearched}
                searching={searching}
                searchError={searchError}
                committedQuery={committedQuery}
                onChooseCandidate={chooseFromUi}
                maintenanceServices={hasSearchMaintenance ? searchMaintenanceServices : null}
                degradedServices={hasSearchDegraded ? searchDegradedServices : null}
                onRetrySearch={retrySearch}
                onClearSearch={handleClearSearch}
                isShow={isShow}
                downloadedSeasons={downloadedSeasons}
                scope={scope}
                onPickScope={pickScope}
                lookupLoading={lookupLoading}
                lookupError={lookupError}
                onRetryLookup={() => {
                  if (selected && lookup) {
                    void fetchLookup(selected, scope, { preserveExisting: true, force: true });
                  } else {
                    setLookupNonce((n) => n + 1);
                  }
                }}
                lookup={lookup}
                redo={redo}
                redoHint={redoHint}
                onSetRedo={setRedo}
                isWhole={isWhole}
                workSeasons={workSeasons}
                seasons={seasons}
                pickedSeasons={pickedSeasons}
                onSelectAllSeasons={() =>
                  setPickedSeasons(new Set(workSeasons.map((s) => s.season)))
                }
                onClearSeasons={() => setPickedSeasons(new Set())}
                onToggleSeason={toggleSeason}
                pickable={pickable}
                episodes={episodes}
                picked={picked}
                onSelectAllEpisodes={() =>
                  setPicked(new Set(pickable.map((e) => e.episode as number)))
                }
                onClearEpisodes={() => setPicked(new Set())}
                onTogglePick={togglePick}
                hasWork={hasWork}
                canOfferRedo={canOfferRedo}
              />
            </Suspense>
          </ChunkErrorBoundary>
        )}

        {/* Recently watched quick-pick */}
        {configured &&
          !hasQuery &&
          !selected &&
          (recentItems.length > 0 || hasRecentMaintenance || hasRecentDegraded ? (
            <section className="animate-fade-in">
              <div className="mb-2.5">
                <h2 className="section-title mb-0">{t("subtitles.recentTitle")}</h2>
                <p className="mt-0.5 text-footnote text-label-2">{t("subtitles.recentSub")}</p>
                {offline && (
                  <p
                    id={recentOfflineGuard.hintId}
                    className="mt-1 text-footnote font-medium text-warning"
                  >
                    {recentOfflineGuard.hintText}
                  </p>
                )}
              </div>
              {recentItems.length > 0 ? (
                <div className="space-y-3">
                  {recentBanner && (
                    <ServiceStatusNotice
                      kind={recentBanner.kind}
                      variant="banner"
                      message={recentBanner.message}
                      submessage={recentBanner.submessage}
                      retrying={recentRetrying}
                      onRetry={() => void fetchRecent(true)}
                    />
                  )}
                  <ScrollFadeStrip
                    data-no-tab-swipe=""
                    scrollClassName="snap-x snap-mandatory scroll-px-5 items-start gap-2.5 pb-1.5 sm:scroll-px-6 lg:scroll-px-8"
                  >
                    {recentItems.map((item) => (
                      <button
                        key={item.key}
                        ref={(el) => {
                          if (el) candidateButtonRefs.current.set(item.key, el);
                          else candidateButtonRefs.current.delete(item.key);
                        }}
                        type="button"
                        {...recentOfflineGuard.getActionProps()}
                        onMouseEnter={offline ? undefined : prefetchSubtitlePicker}
                        onFocus={offline ? undefined : prefetchSubtitlePicker}
                        onClick={() => chooseFromUi(item)}
                        className={`card-interactive group w-[calc(118px*var(--dt,1))] shrink-0 snap-start rounded-[14px] bg-surface p-2 text-left sm:w-[calc(132px*var(--dt,1))] ${
                          offline ? "cursor-not-allowed opacity-50" : "active:scale-[0.97]"
                        }`}
                      >
                        <div className="overflow-hidden rounded-[9px]">
                          <Poster
                            src={item.poster}
                            className="aspect-[2/3] w-full rounded-[9px] transition-transform duration-300 ease-smooth group-hover:scale-[1.03]"
                          />
                        </div>
                        <span className="mt-2 line-clamp-2 text-footnote font-medium text-label [overflow-wrap:anywhere]">
                          {item.title}
                        </span>
                        <span className="mt-0.5 block text-caption text-label-2">
                          {[
                            item.year,
                            item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </button>
                    ))}
                  </ScrollFadeStrip>
                </div>
              ) : hasRecentMaintenance ? (
                <ServiceStatusNotice
                  kind="maintenance"
                  variant="empty"
                  framed
                  title={t("subtitles.recentMaintenanceTitle")}
                  message={t("subtitles.recentMaintenanceBlurb", {
                    services: recentMaintenanceServices,
                  })}
                  onRetry={() => void fetchRecent(true)}
                />
              ) : (
                <ServiceStatusNotice
                  kind="degraded"
                  variant="empty"
                  framed
                  title={t("subtitles.recentDegradedTitle")}
                  message={t("subtitles.recentDegradedBlurb", {
                    services: recentDegradedServices,
                  })}
                  onRetry={() => void fetchRecent(true)}
                />
              )}
            </section>
          ) : !offline && recentLoading ? (
            <RecentWatchedSkeleton />
          ) : null)}

        {/* The user's own requests — or a single unified notice when unconfigured with no history */}
        {!selected &&
          (showUnifiedUnconfigured ? (
          <section className="animate-fade-up">
            <div className="card flex flex-col items-center px-6 py-12 text-center sm:px-8 sm:py-14">
              <span className="flex h-14 w-14 items-center justify-center rounded-full border border-accent/25 bg-accent/15 text-accent-text">
                <SubtitlesIcon className="h-6 w-6" />
              </span>
              <h2 className="mt-5 text-title3 font-semibold text-label">
                {t("subtitles.unconfiguredTitle")}
              </h2>
              <p className="mt-2.5 max-w-[460px] text-subhead leading-relaxed text-label-2">
                {isAdmin
                  ? t("subtitles.unconfiguredAdminBlurb")
                  : t("subtitles.unconfiguredMemberBlurb")}
              </p>
              <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
                {isAdmin && (
                  <Link to="/admin?tab=integrations" className="btn btn-filled">
                    {t("subtitles.openAdminSettings")}
                  </Link>
                )}
                <Link to="/" className={isAdmin ? "btn btn-gray" : "btn btn-filled"}>
                  {t("subtitles.askAssistant")}
                </Link>
              </div>
            </div>
          </section>
        ) : (
          <section>
            <h2 className="section-title">{t("subtitles.myRequests")}</h2>
          {hasActive && (
            <ChunkErrorBoundary variant="silent" onRetry={NotifyPrompt.reset}>
              <Suspense fallback={null}>
                <NotifyPrompt variant="subtitles" show />
              </Suspense>
            </ChunkErrorBoundary>
          )}

          {!offline && mine !== null && allRequests.length > 0 && mineBanner && (
            <ServiceStatusNotice
              kind={mineBanner.kind}
              variant="banner"
              message={mineBanner.message}
              submessage={mineBanner.submessage}
              retrying={mineRetrying}
              onRetry={() => void fetchMine(true)}
              className="mb-4"
            />
          )}

          {offline && mine === null ? null : mine === null && !mineError ? (
            <FilterStripSkeleton className="mb-4" />
          ) : mine !== null && allRequests.length > 0 ? (
            <ScrollFadeStrip className="mb-4" scrollClassName="pb-1">
              {(
                [
                  { key: "all", label: t("subtitles.filters.all"), count: allRequests.length },
                  { key: "in_progress", label: t("subtitles.filters.inProgress"), count: countInProgress },
                  { key: "completed", label: t("subtitles.filters.completed"), count: countCompleted },
                  { key: "failed", label: t("subtitles.filters.failed"), count: countFailed },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  aria-pressed={requestFilter === tab.key}
                  onClick={() => setRequestFilter(tab.key)}
                  className="pill"
                >
                  <span>{tab.label}</span>
                  <span
                    className={`tabular-nums font-normal ${
                      requestFilter === tab.key ? "" : "text-label-3"
                    }`}
                  >
                    {tab.count}
                  </span>
                </button>
              ))}
            </ScrollFadeStrip>
          ) : null}

          {mine === null ? (
            offline ? (
              <EmptyState
                framed
                icon={<SubtitlesIcon className="h-7 w-7 text-accent-text" />}
                title={t("subtitles.offlineEmptyTitle")}
                blurb={t("subtitles.offlineEmptyBlurb")}
              />
            ) : mineError ? (
              <ServiceStatusNotice
                kind="error"
                variant="empty"
                framed
                title={t("subtitles.loadFailed")}
                message={
                  mineError === t("subtitles.loadFailed")
                    ? t("subtitles.loadFailedBlurb")
                    : mineError
                }
                retrying={mineRetrying}
                onRetry={() => void fetchMine(true)}
              />
            ) : (
              <RequestCardSkeleton count={2} showProgress showFooter={false} />
            )
          ) : allRequests.length === 0 ? (
            !offline && mineEmptyState === "error" ? (
              <ServiceStatusNotice
                kind="error"
                variant="empty"
                framed
                title={t("subtitles.loadFailed")}
                message={
                  !mineError || mineError === t("subtitles.loadFailed")
                    ? t("subtitles.loadFailedBlurb")
                    : mineError
                }
                retrying={mineRetrying}
                onRetry={() => void fetchMine(true)}
              />
            ) : !offline && mineEmptyState === "maintenance" ? (
              <ServiceStatusNotice
                kind="maintenance"
                variant="empty"
                framed
                title={t("requests.maintenanceTitle")}
                message={t("subtitles.requestsMaintenanceBanner", {
                  services: mineMaintenanceServices,
                })}
                retrying={mineRetrying}
                onRetry={() => void fetchMine(true)}
              />
            ) : !offline && mineEmptyState === "degraded" ? (
              <ServiceStatusNotice
                kind="degraded"
                variant="empty"
                framed
                title={t("requests.degradedTitle")}
                message={mineDegradedMessage}
                retrying={mineRetrying}
                onRetry={() => void fetchMine(true)}
              />
            ) : (
              <EmptyState
                framed
                icon={<SubtitlesIcon className="h-7 w-7 text-accent-text" />}
                title={t("subtitles.emptyTitle")}
                blurb={t("subtitles.emptyBlurb")}
                action={
                  configured && !offline ? (
                    <button
                      type="button"
                      onClick={() => {
                        searchInputRef.current?.focusAndScroll();
                      }}
                      className="btn btn-filled"
                    >
                      <SearchIcon className="h-[18px] w-[18px]" />
                      <span>{t("subtitles.searchPlaceholder")}</span>
                    </button>
                  ) : undefined
                }
              />
            )
          ) : filteredRequests.length === 0 ? (
            <EmptyState
              framed
              icon={<SubtitlesIcon className="h-7 w-7" />}
              title={t("subtitles.filterEmptyTitle")}
              blurb={t("subtitles.filterEmpty")}
              action={
                <button
                  type="button"
                  onClick={() => setRequestFilter("all")}
                  className="btn btn-sm btn-gray"
                >
                  {t("subtitles.filters.all")}
                </button>
              }
            />
          ) : (
            <>
              {offline && (
                <SnapshotFreshnessNotice savedAt={mineSnapshotAt} className="mb-3 px-0.5" />
              )}
              <div
                key={requestFilter}
                className="grid grid-cols-1 gap-3.5 sm:gap-4 md:grid-cols-2 animate-tab-content-in"
              >
                {filteredRequests.map((r, index) => (
                  <StaggerItem key={r.batch_id ?? r.id} index={index}>
                    <RequestCard
                      request={r}
                      offline={offline}
                      retrying={retryingId === r.id}
                      onRetry={handleRetryRequest}
                      onCancel={handleCancelRequest}
                      onAskAi={askAi}
                      askingAi={askingAiId === r.id}
                      actionsOpen={actionsOpen && actionsTarget?.id === r.id}
                      onOpenActions={handleOpenCardActions}
                    />
                  </StaggerItem>
                ))}
              </div>
            </>
          )}
          </section>
          ))}
      </div>

      {showDockedSubmit && (
        <div
          data-subtitle-dock=""
          className="material-thick sticky bottom-0 z-20 mt-auto border-t border-sep"
          style={{ paddingBottom: "max(var(--tabbar-space), 12px)" }}
        >
          <div className="mx-auto w-full max-w-3xl px-5 pt-3 sm:px-6 lg:px-8">
            <button
              type="button"
              disabled={offline || submitting || selectionCount === 0}
              onClick={() => void submit()}
              className="btn btn-lg btn-filled w-full shadow-[0_10px_30px_-8px_rgb(0_0_0/0.7)] disabled:opacity-100 disabled:bg-surface-3 disabled:text-label-3"
            >
              {submitting ? (
                <>
                  <Spinner className="h-5 w-5" />
                  <span>{t("subtitles.requesting")}</span>
                </>
              ) : offline ? (
                <>
                  <SubtitlesIcon className="h-5 w-5 shrink-0" />
                  <span>{t("subtitles.offlineSubmit")}</span>
                </>
              ) : (
                <>
                  <SubtitlesIcon className="h-5 w-5 shrink-0" />
                  <span>{submitLabel}</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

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
              activeSheetRequest
                ? t("common.actionsSheetTitle", { title: activeSheetRequest.title })
                : undefined
            }
          >
            {activeSheetRequest && (
              <div className="flex flex-col gap-2.5 pt-1">
                {offline && (
                  <p id={sheetOfflineGuard.hintId} className="px-1 text-footnote text-label-2">
                    {sheetOfflineGuard.hintText}
                  </p>
                )}
                {activeSheetIsFailure && (
                  <button
                    type="button"
                    {...sheetOfflineGuard.getActionProps()}
                    disabled={offline || askingAiId !== null}
                    aria-busy={askingAiId !== null || undefined}
                    onClick={() => void askAi(activeSheetRequest)}
                    className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    {askingAiId !== null ? (
                      <Spinner className="h-4 w-4 shrink-0" />
                    ) : (
                      <ChatIcon className="h-4 w-4 shrink-0 text-label-2" />
                    )}
                    <span>{t("subtitles.askAi")}</span>
                  </button>
                )}
                <button
                  type="button"
                  {...sheetOfflineGuard.getActionProps()}
                  onClick={() => {
                    const target = activeSheetRequest;
                    closeCardActions();
                    openReportForRequest(target);
                  }}
                  className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                >
                  <SendIcon className="h-4 w-4 shrink-0 text-label-2" />
                  <span>
                    {t("subtitles.messageOwner", { owner })}
                  </span>
                </button>
                {activeSheetCanCancel && (
                  <button
                    type="button"
                    {...sheetOfflineGuard.getActionProps()}
                    onClick={() => {
                      const target = activeSheetRequest;
                      closeCardActions();
                      handleCancelRequest(target);
                    }}
                    className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                  >
                    <XIcon className="h-4 w-4 shrink-0" />
                    <span>{t("subtitles.cancelRequest")}</span>
                  </button>
                )}
              </div>
            )}
          </Sheet>
        </LazySheetSlot>
      )}

      {(hasOpenedCancel || cancelTarget !== null) && (
        <LazySheetSlot
          chunk={ConfirmSheet}
          open={cancelTarget !== null}
          onClose={() => {
            if (!cancelling) {
              setCancelTarget(null);
              setCancelError(null);
            }
          }}
        >
          <ConfirmSheet
            open={cancelTarget !== null}
            onClose={() => {
              if (!cancelling) {
                setCancelTarget(null);
                setCancelError(null);
              }
            }}
            title={t("subtitles.cancelTitle")}
            message={
              cancelTarget ? t("subtitles.cancelBody", { title: cancelTarget.title }) : undefined
            }
            confirmLabel={t("subtitles.cancelConfirm")}
            cancelLabel={t("subtitles.cancelKeep")}
            onConfirm={() => void confirmCancel()}
            busy={cancelling}
            destructive
            error={cancelError}
          />
        </LazySheetSlot>
      )}
    </div>
  );
}

/** Why the queued episodes of a request are not moving, if they are not. */
function WaitNote({ throughput }: { throughput: SubtitleThroughput }) {
  const { t, i18n } = useTranslation();
  const { owner_name: owner } = useAppConfig();
  if (!throughput.reason) return null;
  const text =
    throughput.reason === "quota"
      ? throughput.paused_until
        ? t("subtitles.waitQuota", { time: clockTime(throughput.paused_until, i18n.language) })
        : t("subtitles.waitQuotaSoon")
      : throughput.reason === "paused"
        ? t("subtitles.waitPaused", { owner })
        : t("subtitles.waitStopped");
  return (
    <p className="mt-3 flex items-start gap-2 rounded-[12px] bg-fill px-3 py-2.5 text-footnote text-label-2">
      <ClockIcon className="mt-px h-4 w-4 shrink-0 text-warning" />
      <span>{text}</span>
    </p>
  );
}

export function resolvePerSeasonCounts(
  request: Pick<SubtitleRequestItem, "whole_show" | "season_counts" | "episodes">,
): [number, { done: number; total: number }][] {
  if (request.season_counts && request.season_counts.length > 0) {
    return request.season_counts.map((sc) => [sc.season, { done: sc.done, total: sc.total }]);
  }
  if (!request.whole_show && request.episodes.length <= 16) return [];
  const bySeason = new Map<number, { done: number; total: number }>();
  for (const e of request.episodes) {
    if (e.season == null) continue;
    const entry = bySeason.get(e.season) ?? { done: 0, total: 0 };
    entry.total += 1;
    if (e.state === "completed" || e.state === "complete" || e.state === "available") {
      entry.done += 1;
    }
    bySeason.set(e.season, entry);
  }
  return [...bySeason.entries()].sort((a, b) => a[0] - b[0]);
}

export function resolveMovieQueuePosition(
  request: Pick<SubtitleRequestItem, "media_type" | "queue_position" | "episodes">,
): number | null {
  if (request.media_type !== "movie") return null;
  const pos = request.queue_position ?? request.episodes[0]?.queue_position ?? null;
  return pos ? pos : null;
}

export async function resolveAskAiRequest(
  req: SubtitleRequestItem,
  fetchDetail: (requestId: number) => Promise<{ request: SubtitleRequestItem }>,
): Promise<SubtitleRequestItem> {
  if (req.logs && req.logs.length > 0) return req;
  try {
    const res = await fetchDetail(req.id);
    if (res?.request) return res.request;
  } catch {
    /* Fall back gracefully: backend /api/chat also loads full context via subtitle_request_id. */
  }
  return req;
}

export async function resolveRetryEpisodeNumbers(
  req: SubtitleRequestItem,
  fetchDetail: (requestId: number) => Promise<{ request: SubtitleRequestItem }>,
): Promise<number[] | null> {
  if (req.whole_show || req.season == null) return null;
  let episodes = req.episodes;
  if (episodes.length === 0 && req.total > 0) {
    try {
      const res = await fetchDetail(req.id);
      if (res?.request?.episodes) {
        episodes = res.request.episodes;
      }
    } catch {
      /* Fall back to season-level retry if detail fetch fails. */
    }
  }
  return episodes
    .filter(
      (e) =>
        e.episode != null &&
        ["failed", "errored", "unavailable", "requestable"].includes(e.state),
    )
    .map((e) => e.episode as number);
}

export const RequestCard = memo(function RequestCard({
  request,
  offline: offlineOverride,
  retrying = false,
  onRetry,
  onCancel,
  onAskAi,
  askingAi = false,
  actionsOpen = false,
  onOpenActions,
}: {
  request: SubtitleRequestItem;
  offline?: boolean;
  retrying?: boolean;
  onRetry: (req: SubtitleRequestItem) => void;
  onCancel: (req: SubtitleRequestItem) => void;
  onAskAi: (req: SubtitleRequestItem) => void;
  askingAi?: boolean;
  actionsOpen?: boolean;
  onOpenActions?: (req: SubtitleRequestItem) => void;
}) {
  const { t } = useTranslation();
  const [episodesExpanded, setEpisodesExpanded] = useState(false);
  const working = ACTIVE_STATUSES.has(request.status);
  const percent =
    request.progress != null
      ? Math.max(0, Math.min(100, Math.round(request.progress)))
      : request.total
        ? Math.round((request.done / request.total) * 100)
        : 0;
  const canCancel = request.can_cancel ?? working;
  const offlineGuard = useOfflineActionGuard({ offline: offlineOverride });
  const { offline } = offlineGuard;

  const scope = request.whole_show
    ? t("subtitles.wholeShow")
    : request.seasons && request.seasons.length > 1
      ? t("subtitles.seasonsList", { seasons: request.seasons.join(", ") })
      : request.season != null
        ? t("subtitles.season", { season: request.season })
        : t("subtitles.movie");

  // A whole show (or multi-season batch with many episodes) groups by season.
  const perSeason = useMemo(() => resolvePerSeasonCounts(request), [request]);
  const movieQueuePosition = resolveMovieQueuePosition(request);

  const inlineError = useMemo(() => resolveRequestError(request, t), [request, t]);

  const hasProblem =
    PROBLEM_STATUSES.has(request.status) ||
    Boolean(inlineError) ||
    Boolean(request.throughput?.reason);
  const isFailure = isRetryableFailureStatus(request.status);
  const isHardFailure = isFailure && request.status !== "partial";

  return (
    <article
      className={`card-interactive group flex h-full flex-col rounded-card bg-surface p-4 sm:p-5 ${
        working && !offline ? "ring-1 ring-inset ring-accent/25" : ""
      }`}
    >
      <div className="flex gap-3.5">
        <Poster
          src={request.poster}
          className="h-24 w-16 shrink-0 rounded-[10px] transition-transform duration-300 ease-smooth group-hover:scale-[1.03]"
        />
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-2 text-body font-semibold text-label [overflow-wrap:anywhere]" title={request.title}>
            {request.title}
          </h3>
          <p className="mt-0.5 text-subhead text-label-2">
            {[request.year, scope].filter(Boolean).join(" · ")}
          </p>
          {/* A saved snapshot is not live, so its badges do not pulse. */}
          <div className={`mt-2 flex flex-wrap gap-1.5 ${offline ? "[&_.dot-live]:hidden" : ""}`}>
            <StateBadge state={request.status} group="status" />
            {working && request.stage && request.stage !== request.status && (
              <StateBadge state={request.stage} group="state" />
            )}
            {request.retranslate && <span className={`tag ${QUIET_TONE}`}>{t("subtitles.redoTag")}</span>}
            {request.unseen && <span className={`tag ${WORKING_TONE}`}>{t("subtitles.newTag")}</span>}
          </div>
        </div>
      </div>

      {request.total > 0 && (
        <div className="mt-4">
          <div className="flex justify-between gap-3 text-footnote">
            <span className="min-w-0 text-label-2">
              {t("subtitles.progress", { done: request.done, total: request.total })}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-label">{percent}%</span>
          </div>
          <AnimatedProgress
            value={Math.max(2, percent)}
            active={working && !offline}
            className="mt-1.5"
            ariaLabel={t("subtitles.progressAria", { title: request.title })}
            toneClass={
              isHardFailure
                ? "bg-danger"
                : working
                  ? "bg-accent"
                  : request.status === "cancelled"
                    ? "bg-label-3"
                    : "bg-positive"
            }
          />
        </div>
      )}

      {movieQueuePosition ? (
        <p className="mt-2 text-footnote text-label-2">
          {t("subtitles.queuePosition", { n: movieQueuePosition })}
        </p>
      ) : null}

      {(working || request.throughput?.reason) && <WaitNote throughput={request.throughput} />}

      {inlineError && (
        <div
          className={`mt-3 flex items-start gap-2 rounded-[12px] px-3 py-2.5 text-footnote text-label ${
            isHardFailure ? "bg-danger/[0.1]" : "bg-warning/[0.1]"
          }`}
        >
          <AlertIcon
            className={`mt-px h-4 w-4 shrink-0 ${isHardFailure ? "text-danger" : "text-warning"}`}
          />
          <span className="min-w-0 break-words">{inlineError}</span>
        </div>
      )}

      {perSeason.length > 0 ? (
        <ul className="mt-3 space-y-1 border-t border-sep pt-3">
          {perSeason.map(([season, counts]) => (
            <li key={season} className="flex justify-between gap-3 text-footnote">
              <span className="text-label-2">{t("subtitles.season", { season })}</span>
              <span className="tabular-nums text-label">
                {t("subtitles.progress", { done: counts.done, total: counts.total })}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        request.media_type === "show" &&
        request.episodes.length > 0 && (() => {
          const shouldCollapse = request.episodes.length > 6;
          const primaryEpisodes = shouldCollapse
            ? request.episodes.slice(0, 6)
            : request.episodes;
          const overflowEpisodes = shouldCollapse ? request.episodes.slice(6) : [];
          const renderEpisodeTag = (e: SubtitleRequestItem["episodes"][number], i: number) => {
            const epProgress =
              e.progress != null && e.progress > 0 && e.progress < 100
                ? ` ${Math.round(e.progress)}%`
                : "";
            const stateSummary = [
              t(`subtitles.state.${e.state}`, { defaultValue: e.state }),
              e.queue_position ? t("subtitles.queuePosition", { n: e.queue_position }) : "",
              describeEpisodeError(e, t),
            ]
              .filter(Boolean)
              .join(" · ");
            const state = e.state as string;
            const isDoneState =
              state === "available" || state === "completed" || state === "complete";
            const isWorkingState =
              state === "in_progress" ||
              state === "extracting" ||
              state === "translating";
            const isWaitingState =
              state === "queued" ||
              state === "requestable" ||
              state === "paused" ||
              state === "partial";
            const isFailedState =
              state === "unavailable" || state === "failed" || state === "errored";
            return (
              <span
                key={`${e.season}-${e.episode}-${i}`}
                title={stateSummary}
                className={`tag font-mono ${TONE[e.state] ?? QUIET_TONE}`}
              >
                {isDoneState ? (
                  <CheckIcon className="h-3 w-3 shrink-0 [stroke-width:2.6]" />
                ) : isWorkingState && !offline ? (
                  <Spinner className="h-3 w-3 shrink-0" />
                ) : isWaitingState || isWorkingState ? (
                  <ClockIcon className="h-3 w-3 shrink-0 [stroke-width:2.2]" />
                ) : isFailedState ? (
                  <AlertIcon className="h-3 w-3 shrink-0 [stroke-width:2.2]" />
                ) : (
                  <XIcon className="h-3 w-3 shrink-0 opacity-75 [stroke-width:2.2]" />
                )}
                <span>{(episodeLabel(e) ?? "—") + epProgress}</span>
                <span className="sr-only"> — {stateSummary}</span>
              </span>
            );
          };
          return (
            <div className="mt-3 border-t border-sep pt-3">
              <div className="flex flex-wrap gap-1.5">
                {primaryEpisodes.map((e, i) => renderEpisodeTag(e, i))}
              </div>
              {shouldCollapse && (
                <>
                  <div
                    className="disclosure-panel"
                    data-open={episodesExpanded ? "true" : "false"}
                  >
                    <div>
                      <div className="flex flex-wrap gap-1.5 pt-1.5">
                        {overflowEpisodes.map((e, i) => renderEpisodeTag(e, i + 6))}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-expanded={episodesExpanded}
                    onClick={() => {
                      haptic();
                      setEpisodesExpanded((prev) => !prev);
                    }}
                    className="btn btn-sm btn-gray btn-wrap mt-2.5 px-3.5 text-footnote"
                  >
                    {episodesExpanded
                      ? t("subtitles.showLessEpisodes")
                      : t("subtitles.showAllEpisodes", { count: request.episodes.length })}
                  </button>
                </>
              )}
            </div>
          );
        })()
      )}

      {(canCancel || hasProblem) && (
        <div className="mt-3 flex flex-wrap items-stretch gap-2.5 border-t border-sep pt-3">
          {offline && (
            <span id={offlineGuard.hintId} className="sr-only">
              {offlineGuard.hintText}
            </span>
          )}
          {hasProblem ? (
            <>
              {isFailure ? (
                <button
                  type="button"
                  {...offlineGuard.getActionProps(retrying)}
                  onClick={() => onRetry(request)}
                  aria-busy={retrying || undefined}
                  aria-label={`${t("common.retry")} — ${request.title}`}
                  className="btn btn-filled btn-wrap min-w-0 flex-auto gap-1.5 px-4"
                >
                  {retrying ? (
                    <Spinner className="h-4 w-4 shrink-0" />
                  ) : (
                    <RefreshIcon className="h-4 w-4 shrink-0" />
                  )}
                  <span>{t("common.retry")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  {...offlineGuard.getActionProps()}
                  disabled={offline || askingAi}
                  aria-busy={askingAi || undefined}
                  onClick={() => onAskAi(request)}
                  className="btn btn-tinted btn-wrap min-w-0 flex-auto gap-1.5 px-4"
                >
                  {askingAi ? (
                    <Spinner className="h-4 w-4 shrink-0" />
                  ) : (
                    <ChatIcon className="h-4 w-4 shrink-0" />
                  )}
                  <span>{t("subtitles.askAi")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenActions?.(request)}
                aria-haspopup="dialog"
                aria-expanded={actionsOpen}
                aria-label={`${t("common.moreActions")} — ${request.title}`}
                className="btn btn-gray btn-wrap min-w-0 flex-auto gap-1.5 px-4"
              >
                <MoreHorizontalIcon className="h-4 w-4 shrink-0" />
                <span>{t("common.moreActions")}</span>
              </button>
            </>
          ) : canCancel ? (
            <button
              type="button"
              {...offlineGuard.getActionProps()}
              onClick={() => onCancel(request)}
              className="btn btn-destructive btn-wrap gap-1.5 px-4"
            >
              <XIcon className="h-4 w-4 shrink-0" />
              <span>{t("subtitles.cancelRequest")}</span>
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
});
