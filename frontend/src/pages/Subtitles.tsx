import {
  Suspense,
  forwardRef,
  lazy,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import {
  api,
  ApiError,
  isAbortError,
  NetworkError,
  peekApiCache,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  subscribeApiCache,
  type ServiceHealthMeta,
  type SubtitleCandidate,
  type SubtitleEpisode,
  type SubtitleLookup,
  type SubtitleRequestItem,
  type SubtitleThroughput,
} from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ChevronRight,
  ClockIcon,
  DiscordIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  SearchIcon,
  SendIcon,
  Spinner,
  SubtitlesIcon,
  XIcon,
} from "../components/Icons";
import { AnimatedProgress, StaggerItem } from "../components/Motion";
import { EmptyState } from "../components/EmptyState";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { ServiceStatusNotice } from "../components/ServiceStatusNotice";
import { formatServiceNames } from "../utils/statusMappers";
import { useReportIssue } from "../components/Layout";
import { BarButton, NavBar } from "../components/NavBar";
import { Poster } from "../components/Poster";
import {
  FilterStripSkeleton,
  RecentWatchedSkeleton,
  RequestCardSkeleton,
  RowsSkeleton,
  SearchRowsSkeleton,
} from "../components/Skeleton";
import { PullToRefresh } from "../components/PullToRefresh";
import { isTouchDevice } from "../utils/platform";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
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
import { usePolling } from "../hooks/usePolling";
import { useTabReselect } from "../hooks/useTabReselect";
import { useTransitionFocus } from "../hooks/useTransitionFocus";
import { scrollElementIntoView } from "../utils/scroll";

// A request in flight moves every few minutes per episode; nothing moving
// means the list only changes when the user acts.
const ACTIVE_POLL_MS = 15_000;
const IDLE_POLL_MS = 60_000;

type MySubtitles = Awaited<ReturnType<typeof api.mySubtitles>>;
/** A season number, or the whole show. */
type Scope = number | "all";
type RequestFilter = "all" | "in_progress" | "completed" | "failed";

const DONE_TONE = "tag-green";
const WORKING_TONE = "tag-orange";
const WAITING_TONE = "tag-amber";
const BAD_TONE = "tag-red";
const QUIET_TONE = "tag-gray";

const TONE: Record<string, string> = {
  available: DONE_TONE,
  completed: DONE_TONE,
  complete: DONE_TONE,
  requestable: WAITING_TONE,
  in_progress: WORKING_TONE,
  queued: WORKING_TONE,
  extracting: WORKING_TONE,
  translating: WORKING_TONE,
  paused: WAITING_TONE,
  partial: WAITING_TONE,
  unavailable: BAD_TONE,
  failed: BAD_TONE,
  errored: BAD_TONE,
  cancelled: QUIET_TONE,
  not_downloaded: QUIET_TONE,
};

const ACTIVE_STATUSES = new Set(["in_progress", "queued", "extracting", "translating", "paused"]);
const PROBLEM_STATUSES = new Set(["failed", "errored", "unavailable", "partial", "paused"]);

function episodeLabel(e: { season: number | null; episode: number | null }): string | null {
  if (e.season == null || e.episode == null) return null;
  return `S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`;
}

/** An episode that has Greek now and could be translated again. */
function redoable(e: SubtitleEpisode): boolean {
  return e.state === "available" && e.retranslatable !== false;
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

function StateBadge({ state, group = "state" }: { state: string; group?: "state" | "status" }) {
  const { t } = useTranslation();
  const isLive = state === "translating" || state === "extracting" || state === "in_progress";
  return (
    <span className={`tag ${TONE[state] ?? QUIET_TONE}`}>
      {isLive && (
        <span
          aria-hidden="true"
          className="dot-live h-1.5 w-1.5 rounded-full bg-current"
        />
      )}
      {t(`subtitles.${group}.${state}`, { defaultValue: state })}
    </span>
  );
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
  const isAdmin = user?.role === "admin";
  const { owner_name: owner, discord_configured: discordConfigured } = useAppConfig();

  const [mine, setMine] = useState<MySubtitles | null>(
    () => peekApiCache<MySubtitles>("/subtitles/me") ?? null,
  );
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
  const [toast, setToast] = useState<ToastData | null>(null);
  const [hasShownToast, setHasShownToast] = useState(false);
  const [recentItems, setRecentItems] = useState<SubtitleCandidate[]>(
    () =>
      peekApiCache<{ items: SubtitleCandidate[] } & ServiceHealthMeta>("/subtitles/recent")
        ?.items ?? [],
  );
  const [recentDegraded, setRecentDegraded] = useState<Record<string, string>>(
    () =>
      peekApiCache<{ items: SubtitleCandidate[] } & ServiceHealthMeta>("/subtitles/recent")
        ?.degraded ?? {},
  );
  const [recentMaintenance, setRecentMaintenance] = useState<string[]>(
    () =>
      peekApiCache<{ items: SubtitleCandidate[] } & ServiceHealthMeta>("/subtitles/recent")
        ?.maintenance ?? [],
  );
  const [recentLoading, setRecentLoading] = useState(
    () => peekApiCache<{ items: SubtitleCandidate[] }>("/subtitles/recent") === undefined,
  );

  const [cancelTarget, setCancelTarget] = useState<SubtitleRequestItem | null>(null);
  const [hasOpenedCancel, setHasOpenedCancel] = useState(false);

  useEffect(() => {
    if (toast) setHasShownToast(true);
  }, [toast]);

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
  const searchInputRef = useRef<SubtitleSearchInputHandle>(null);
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
    try {
      const res = await api.mySubtitles(
        force ? { force: true } : signal ? { signal, revalidate: "await" } : undefined,
      );
      if (signal?.aborted || lastMineRef.current === res) return;
      lastMineRef.current = res;
      setMine(res);
      setMineError(null);
    } catch (err) {
      if (isAbortError(err)) return;
      lastMineRef.current = null;
      setMineError(resolveSubtitleErrorMessage(err, t, t("subtitles.loadFailed")));
    }
  }, [t]);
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
      options?: { preserveExisting?: boolean },
    ) => {
      if (target.media_type === "show" && targetScope == null) return;
      const preserveExisting = options?.preserveExisting === true;
      const showSkeleton = !preserveExisting || lookupRef.current === null;
      lookupAbortRef.current?.abort();
      const controller = new AbortController();
      lookupAbortRef.current = controller;
      const seq = ++lookupSeqRef.current;
      if (showSkeleton) {
        setLookupLoading(true);
      }
      setLookupError(null);
      if (!preserveExisting) {
        lookupRef.current = null;
        setLookup(null);
      }
      try {
        const res = await api.lookupSubtitles(
          {
            media_type: target.media_type,
            title: target.title,
            year: target.year,
            tmdb_id: target.tmdb_id,
            tvdb_id: target.tvdb_id,
            season: target.media_type === "show" && targetScope !== "all" ? targetScope : null,
          },
          controller.signal,
        );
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
        fetchLookup(selected, scope, { preserveExisting: true }),
        fetchMine(true),
      ]);
      return;
    }
    await fetchMine(true);
  }, [selected, scope, fetchLookup, fetchMine]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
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

  useEffect(() => {
    const titleParam = searchParams.get("title")?.trim();
    if (!titleParam) return;
    const typeParam = searchParams.get("type")?.trim() || null;
    const yearRaw = searchParams.get("year")?.trim();
    const yearParam = yearRaw ? Number(yearRaw) : null;
    const paramKey = `${location.key}:${titleParam}:${typeParam ?? ""}:${yearRaw ?? ""}`;
    if (handledParamRef.current === paramKey) return;
    handledParamRef.current = paramKey;
    skipNextDebounceRef.current = titleParam;

    searchInputRef.current?.setValue(titleParam);
    setHasQuery(true);
    setCommittedQuery(titleParam);
    setSelected(null);
    setSearchError(null);
    setSearchDegraded({});
    setSearchMaintenance([]);
    setSearching(true);
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const seq = ++searchSeqRef.current;

    void api
      .searchSubtitleTitles(titleParam, controller.signal)
      .then((res) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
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
        if (searchAbortRef.current === controller) {
          searchAbortRef.current = null;
        }
        if (seq === searchSeqRef.current && !controller.signal.aborted) setSearching(false);
        setSearchParams({}, { replace: true });
      });
    return () => {
      controller.abort();
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
    };
  }, [searchParams, location.key, choose, setSearchParams, t]);

  const fetchRecent = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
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
    }
  }, []);

  useEffect(() => {
    if (!configured) {
      setRecentLoading(false);
      return;
    }
    const controller = new AbortController();
    void fetchRecent(controller.signal);
    return () => {
      controller.abort();
    };
  }, [configured, fetchRecent]);

  // Library search: only titles the server actually has (debounced 400 ms in SubtitleSearchInput).
  useEffect(() => {
    const trimmed = committedQuery.trim();
    if (!trimmed || !configured) {
      if (configured && skipNextDebounceRef.current) {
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
    setSearching(true);
    setSearchError(null);
    setSearchDegraded({});
    setSearchMaintenance([]);
    void api
      .searchSubtitleTitles(trimmed, controller.signal)
      .then((res) => {
        if (seq !== searchSeqRef.current || controller.signal.aborted) return;
        setSearchError(null);
        setCandidates(res.candidates);
        setSearchDegraded(res.degraded ?? {});
        setSearchMaintenance(res.maintenance ?? []);
      })
      .catch((err) => {
        if (isAbortError(err) || seq !== searchSeqRef.current) return;
        setCandidates([]);
        setSearchDegraded({});
        setSearchMaintenance([]);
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
  }, [committedQuery, configured, searchNonce, t]);

  const isShow = selected?.media_type === "show";
  const isWhole = isShow && scope === "all";

  // Per-episode state for the chosen title: one season at a time for shows,
  // or the per-season overview for "Whole series".
  useEffect(() => {
    if (!selected || (selected.media_type === "show" && scope == null)) return;
    void fetchLookup(selected, scope);
    return () => {
      lookupAbortRef.current?.abort();
      lookupAbortRef.current = null;
    };
  }, [selected, scope, lookupNonce, fetchLookup]);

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
    searchInputRef.current?.setValue("");
    setHasQuery(false);
    setCommittedQuery("");
    closeSelectionRef.current();
  }, []);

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
    if (!selected || selectionCount === 0) return;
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
      setToast({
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
      setToast({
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
      await api.cancelSubtitles(cancelTarget.id);
      setToast({
        id: `sub-cancel-${Date.now()}`,
        type: "success",
        title: t("subtitles.cancelledToast"),
        message: cancelTarget.title,
      });
      setCancelTarget(null);
      setLookupNonce((n) => n + 1);
      void fetchMine();
    } catch (err) {
      setCancelError(resolveSubtitleErrorMessage(err, t, t("subtitles.cancelFailedToast")));
    } finally {
      setCancelling(false);
    }
  };

  const openDiscordModal = useCallback(
    (req: SubtitleRequestItem) => {
      openReportIssue({
        initialSummary: "",
        description: t("subtitles.discordSubtitle", { title: req.title, owner }),
        placeholder: t("subtitles.discordPlaceholder"),
        successToastTitle: t("subtitles.discordSentTitle"),
        context: {
          title: req.title,
          badge: <StateBadge state={req.status} group="status" />,
          error: req.error,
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

  const askAi = useCallback(
    (req: SubtitleRequestItem) => {
      navigate("/", {
        state: {
          prompt: t("subtitles.askAiPrompt", { title: req.title }),
          subtitleRequestId: req.id,
          subtitleContext: {
            request_id: req.id,
            title: req.title,
            media_type: req.media_type,
            status: req.status,
            stage: req.stage ?? null,
            error: req.error ?? null,
            logs: (req.logs ?? []).slice(-15),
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
      if (retryingIdRef.current !== null) return;
      setRetryingId(req.id);
      setToast(null);
      try {
        const searchRes = await api.searchSubtitleTitles(req.title);
        const match = pickBestSubtitleCandidate(
          searchRes.candidates,
          req.title,
          req.media_type,
          req.year,
        );
        if (!match) {
          if (searchRes.maintenance && searchRes.maintenance.length > 0) {
            const services = formatServiceNames(searchRes.maintenance, isAdmin, t);
            setToast({
              id: `sub-retry-maint-${Date.now()}-${req.id}`,
              type: "warning",
              title: t("subtitles.failedToast"),
              message: t("subtitles.retryMaintenanceToast", { services }),
            });
            return;
          }
          if (searchRes.degraded && Object.keys(searchRes.degraded).length > 0) {
            const services = formatServiceNames(searchRes.degraded, isAdmin, t);
            setToast({
              id: `sub-retry-deg-${Date.now()}-${req.id}`,
              type: "error",
              title: t("subtitles.failedToast"),
              message: t("subtitles.retryDegradedToast", { services }),
            });
            return;
          }
          throw new Error(t("subtitles.lookupFailed"));
        }
        const retryEps =
          !req.whole_show && req.season != null
            ? req.episodes
                .filter(
                  (e) =>
                    e.episode != null &&
                    ["failed", "errored", "unavailable", "requestable"].includes(e.state),
                )
                .map((e) => e.episode as number)
            : null;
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
        setToast({
          id: `sub-retry-${Date.now()}-${req.id}`,
          type: "success",
          title: t("subtitles.requestedToast"),
          message: res.message,
        });
        setLookupNonce((n) => n + 1);
        void fetchMine();
      } catch (err) {
        const resolved = resolveSubtitleError(err, t, t("subtitles.lookupFailed"));
        setToast({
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
    [t, fetchMine, isAdmin],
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

  const showUnifiedUnconfigured = !configured && mine !== null && allRequests.length === 0;
  const hasSearchMaintenance = searchMaintenance.length > 0;
  const hasSearchDegraded = Object.keys(searchDegraded).length > 0;
  const searchMaintenanceServices = useMemo(
    () => formatServiceNames(searchMaintenance, isAdmin, t),
    [searchMaintenance, isAdmin, t],
  );
  const searchDegradedServices = useMemo(
    () => formatServiceNames(searchDegraded, isAdmin, t),
    [searchDegraded, isAdmin, t],
  );
  const hasRecentMaintenance = recentMaintenance.length > 0;
  const hasRecentDegraded = Object.keys(recentDegraded).length > 0;
  const recentMaintenanceServices = useMemo(
    () => formatServiceNames(recentMaintenance, isAdmin, t),
    [recentMaintenance, isAdmin, t],
  );
  const recentDegradedServices = useMemo(
    () => formatServiceNames(recentDegraded, isAdmin, t),
    [recentDegraded, isAdmin, t],
  );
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
    <div ref={rootRef} className={selected ? "flex min-h-full flex-col" : "pb-tabbar"}>
      <PullToRefresh onRefresh={refreshActiveView} />
      <NavBar
        title={selected ? selected.title : t("subtitles.title")}
        large={!selected}
        back={selected ? { label: t("subtitles.back"), onClick: closeSelection } : undefined}
        backButtonRef={backButtonRef}
        trailing={
          // Touch screens pull the list down to refresh instead.
          isTouchDevice() ? undefined : (
            <BarButton label={t("requests.refresh")} onClick={() => void handleManualRefresh()}>
              <RefreshIcon className={`h-5 w-5 ${refreshing ? "animate-spin text-accent-text" : ""}`} />
            </BarButton>
          )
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
              <SubtitleSearchInput
                ref={searchInputRef}
                initialValue={committedQuery}
                searching={searching}
                onHasQueryChange={handleHasQueryChange}
                onCommitQuery={handleCommitQuery}
                onClear={handleClearSearch}
                onTyping={closeSelectionIfOpen}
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
        {/* Search results */}
        {configured && hasQuery && !selected && (
          <section className="animate-fade-in">
            {candidates.length > 0 ? (
              <div className="space-y-3">
                {hasSearchMaintenance && (
                  <ServiceStatusNotice
                    kind="maintenance"
                    variant="banner"
                    message={t("subtitles.searchMaintenanceBanner", {
                      services: searchMaintenanceServices,
                    })}
                    onRetry={retrySearch}
                  />
                )}
                {hasSearchDegraded && (
                  <ServiceStatusNotice
                    kind="degraded"
                    variant="banner"
                    message={t("subtitles.searchDegradedBanner", {
                      services: searchDegradedServices,
                    })}
                    onRetry={retrySearch}
                  />
                )}
                <ul className="group-list">
                  {candidates.map((c) => (
                    <li key={c.key}>
                      <button
                        ref={(el) => {
                          if (el) candidateButtonRefs.current.set(c.key, el);
                          else candidateButtonRefs.current.delete(c.key);
                        }}
                        type="button"
                        onClick={() => chooseFromUi(c)}
                        className="row row-press gap-3.5 py-3"
                      >
                        <Poster src={c.poster} className="h-[72px] w-12 rounded-lg" />
                        <span className="min-w-0 flex-1">
                          <span className="line-clamp-2 text-body font-medium text-label">
                            {c.title}
                          </span>
                          <span className="block text-subhead text-label-2">
                            {[c.year, c.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show")]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : hasSearched && !searching && searchError ? (
              <div role="alert" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                  <AlertIcon className="h-6 w-6" />
                </span>
                <p className="mt-3 text-body font-semibold text-label">{searchError}</p>
                <button
                  type="button"
                  onClick={retrySearch}
                  className="btn btn-sm btn-gray mt-4"
                >
                  {t("common.retry")}
                </button>
              </div>
            ) : hasSearched && !searching && hasSearchMaintenance ? (
              <ServiceStatusNotice
                kind="maintenance"
                variant="empty"
                framed
                title={t("subtitles.searchMaintenanceTitle")}
                message={t("subtitles.searchMaintenanceBlurb", {
                  services: searchMaintenanceServices,
                })}
                onRetry={retrySearch}
                secondaryAction={
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="btn btn-plain"
                  >
                    {t("subtitles.clearSearch")}
                  </button>
                }
              />
            ) : hasSearched && !searching && hasSearchDegraded ? (
              <ServiceStatusNotice
                kind="degraded"
                variant="empty"
                framed
                title={t("subtitles.searchDegradedTitle")}
                message={t("subtitles.searchDegradedBlurb", {
                  services: searchDegradedServices,
                })}
                onRetry={retrySearch}
                secondaryAction={
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="btn btn-plain"
                  >
                    {t("subtitles.clearSearch")}
                  </button>
                }
              />
            ) : hasSearched && !searching ? (
              <EmptyState
                framed
                icon={<SearchIcon className="h-7 w-7" />}
                title={t("subtitles.noResultsTitle")}
                blurb={t("subtitles.noResults", { query: committedQuery })}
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
            ) : (
              <SearchRowsSkeleton count={4} />
            )}
          </section>
        )}

        {/* The chosen title */}
        {selected && (
          <section className="animate-push-in">
            <div className="flex items-center gap-3">
              <Poster
                src={selected.poster}
                className="h-16 w-11 shrink-0 rounded-lg ring-1 ring-white/[0.08]"
                iconClassName="h-5 w-5"
              />
              <div className="min-w-0 flex-1">
                <p className="text-subhead font-medium text-label-2 [overflow-wrap:anywhere]">
                  {[
                    selected.year,
                    selected.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
            </div>

            {isShow && (
              <ScrollFadeStrip className="mt-2.5" scrollClassName="pb-1">
                {downloadedSeasons.length > 1 && (
                  <button
                    type="button"
                    aria-pressed={scope === "all"}
                    onClick={() => pickScope("all")}
                    className="pill"
                  >
                    {t("subtitles.wholeShow")}
                  </button>
                )}
                {downloadedSeasons.map((s) => (
                  <button
                    key={s.season}
                    type="button"
                    aria-pressed={scope === s.season}
                    onClick={() => pickScope(s.season)}
                    className="pill"
                  >
                    {t("subtitles.season", { season: s.season })}
                  </button>
                ))}
              </ScrollFadeStrip>
            )}

            <div className="mt-2">
              {lookupLoading ? (
                <RowsSkeleton count={4} />
              ) : lookup ? (
                <>
                  {lookupError && (
                    <InlineErrorBanner
                      message={lookupError}
                      onRetry={() => void fetchLookup(selected, scope, { preserveExisting: true })}
                      className="mb-4"
                    />
                  )}
                  {redo && (
                    <div className="mb-4 flex items-start gap-3 rounded-[16px] bg-accent/[0.1] p-4 animate-fade-up">
                      <SubtitlesIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                      <div className="min-w-0 flex-1">
                        <p className="text-body font-semibold text-label">{t("subtitles.redoTitle")}</p>
                        <p className="mt-0.5 text-subhead text-label-2">{redoHint}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setRedo(false)}
                        className="btn btn-plain -my-2 -mr-2 shrink-0 text-subhead"
                      >
                        {t("subtitles.redoCancel")}
                      </button>
                    </div>
                  )}

                  {isWhole ? (
                    <>
                      {workSeasons.length > 1 && (
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
                          <button
                            type="button"
                            onClick={() => setPickedSeasons(new Set(workSeasons.map((s) => s.season)))}
                            className="btn btn-sm btn-tinted"
                          >
                            {t("subtitles.selectAll")}
                          </button>
                          {pickedSeasons.size > 0 && (
                            <button
                              type="button"
                              onClick={() => setPickedSeasons(new Set())}
                              className="btn btn-sm btn-gray text-label-2"
                            >
                              {t("subtitles.clear")}
                            </button>
                          )}
                        </div>
                      )}
                      <ul className="group-list">
                        {seasons.map((s) => {
                          const canSelect = redo
                            ? s.downloaded > 0
                            : Math.max(0, s.downloaded - s.with_subtitle) > 0;
                          return (
                            <SeasonRow
                              key={s.season}
                              season={s}
                              selectable={canSelect}
                              checked={pickedSeasons.has(s.season)}
                              onToggle={toggleSeason}
                              onOpen={pickScope}
                            />
                          );
                        })}
                      </ul>
                    </>
                  ) : (
                    <>
                      {isShow && pickable.length > 1 && (
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
                          <button
                            type="button"
                            onClick={() =>
                              setPicked(new Set(pickable.map((e) => e.episode as number)))
                            }
                            className="btn btn-sm btn-tinted"
                          >
                            {redo ? t("subtitles.selectAll") : t("subtitles.selectMissing")}
                          </button>
                          {picked.size > 0 && (
                            <button
                              type="button"
                              onClick={() => setPicked(new Set())}
                              className="btn btn-sm btn-gray text-label-2"
                            >
                              {t("subtitles.clear")}
                            </button>
                          )}
                        </div>
                      )}

                      <ul className="group-list">
                        {episodes.map((e, i) => (
                          <EpisodeRow
                            key={`${e.season}-${e.episode}-${i}`}
                            episode={e}
                            redoMode={redo}
                            selectable={
                              isShow && e.episode != null && (redo ? redoable(e) : e.state === "requestable")
                            }
                            checked={e.episode != null && picked.has(e.episode)}
                            onToggle={togglePick}
                          />
                        ))}
                      </ul>
                    </>
                  )}

                  {!hasWork &&
                    // While something is being made its badge says so; "nothing
                    // missing" would read as if the request had been dropped.
                    !episodes.some((e) => e.state === "in_progress") && (
                      <div className="mt-3 rounded-card bg-surface px-4 py-4">
                        <p className="text-subhead text-label-2">
                          {isShow && downloadedSeasons.length === 0
                            ? t("subtitles.noDownloadedEpisodes")
                            : redo
                              ? t("subtitles.redoNone")
                              : t("subtitles.nothingMissing")}
                        </p>
                      </div>
                    )}

                  {/* The way to a new translation stays quiet: most visits
                      are for missing subtitles, not bad ones. */}
                  {!redo && canOfferRedo && (
                    <div className="mt-3 flex justify-center">
                      <button
                        type="button"
                        onClick={() => setRedo(true)}
                        className="btn btn-plain text-subhead text-label-2"
                      >
                        {t("subtitles.redoLink")}
                      </button>
                    </div>
                  )}
                </>
              ) : lookupError ? (
                <InlineErrorBanner
                  message={lookupError}
                  onRetry={() => setLookupNonce((n) => n + 1)}
                />
              ) : null}
            </div>
          </section>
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
              </div>
              {recentItems.length > 0 ? (
                <div className="space-y-3">
                  {hasRecentMaintenance && (
                    <ServiceStatusNotice
                      kind="maintenance"
                      variant="banner"
                      message={t("subtitles.recentMaintenanceBanner", {
                        services: recentMaintenanceServices,
                      })}
                      onRetry={() => void fetchRecent(true)}
                    />
                  )}
                  {hasRecentDegraded && (
                    <ServiceStatusNotice
                      kind="degraded"
                      variant="banner"
                      message={t("subtitles.recentDegradedBanner", {
                        services: recentDegradedServices,
                      })}
                      onRetry={() => void fetchRecent(true)}
                    />
                  )}
                  <ul className="group-list">
                    {recentItems.map((item) => (
                      <li key={item.key}>
                        <button
                          ref={(el) => {
                            if (el) candidateButtonRefs.current.set(item.key, el);
                            else candidateButtonRefs.current.delete(item.key);
                          }}
                          type="button"
                          onClick={() => chooseFromUi(item)}
                          className="row row-press gap-3.5 py-2.5"
                        >
                          <Poster src={item.poster} className="h-14 w-9 rounded-md" />
                          <span className="min-w-0 flex-1">
                            <span className="line-clamp-1 text-body font-medium text-label">
                              {item.title}
                            </span>
                            <span className="block text-footnote text-label-2">
                              {[
                                item.year,
                                item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                          <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
                        </button>
                      </li>
                    ))}
                  </ul>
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
          ) : recentLoading ? (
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
            <Suspense fallback={null}>
              <NotifyPrompt variant="subtitles" show />
            </Suspense>
          )}

          {mine !== null && mineError && (
            <InlineErrorBanner
              message={mineError}
              onRetry={() => void fetchMine()}
              className="mb-4"
            />
          )}

          {mine === null && !mineError ? (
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
            mineError ? (
              <EmptyState
                framed
                tone="amber"
                icon={<AlertIcon className="h-7 w-7" />}
                title={t("subtitles.loadFailed")}
                blurb={
                  mineError === t("subtitles.loadFailed")
                    ? t("subtitles.loadFailedBlurb")
                    : mineError
                }
                action={
                  <button
                    type="button"
                    onClick={() => void fetchMine()}
                    className="btn btn-sm btn-gray"
                  >
                    {t("common.retry")}
                  </button>
                }
              />
            ) : (
              <RequestCardSkeleton count={2} />
            )
          ) : allRequests.length === 0 ? (
            <EmptyState
              framed
              icon={<SubtitlesIcon className="h-7 w-7 text-accent-text" />}
              title={t("subtitles.emptyTitle")}
              blurb={t("subtitles.emptyBlurb")}
              action={
                configured ? (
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
            <div className="grid grid-cols-1 gap-3.5 sm:gap-4 md:grid-cols-2">
              {filteredRequests.map((r, index) => (
                <StaggerItem key={r.batch_id ?? r.id} index={index}>
                  <RequestCard
                    request={r}
                    retrying={retryingId === r.id}
                    discordConfigured={discordConfigured}
                    owner={owner}
                    onRetry={handleRetryRequest}
                    onCancel={handleCancelRequest}
                    onAskAi={askAi}
                    onDiscord={openDiscordModal}
                  />
                </StaggerItem>
              ))}
            </div>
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
              disabled={submitting || selectionCount === 0}
              onClick={() => void submit()}
              className="btn btn-lg btn-filled w-full shadow-[0_10px_30px_-8px_rgb(0_0_0/0.7)] disabled:opacity-100 disabled:bg-surface-3 disabled:text-label-3"
            >
              {submitting ? (
                <>
                  <Spinner className="h-5 w-5" />
                  <span>{t("subtitles.requesting")}</span>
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

      {(hasOpenedCancel || cancelTarget !== null) && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}

      {(hasShownToast || toast !== null) && (
        <Suspense fallback={null}>
          <Toast toast={toast} showDiagnostics={isAdmin} onClose={() => setToast(null)} />
        </Suspense>
      )}
    </div>
  );
}

type SubtitleSearchInputHandle = {
  focus: (options?: FocusOptions) => void;
  focusAndScroll: () => void;
  setValue: (next: string) => void;
};

const SubtitleSearchInput = memo(
  forwardRef<
    SubtitleSearchInputHandle,
    {
      initialValue: string;
      searching: boolean;
      onHasQueryChange: (hasQuery: boolean) => void;
      onCommitQuery: (query: string) => void;
      onClear: () => void;
      onTyping: () => void;
    }
  >(function SubtitleSearchInput(
    { initialValue, searching, onHasQueryChange, onCommitQuery, onClear, onTyping },
    ref,
  ) {
    const { t } = useTranslation();
    const [value, setValue] = useState(initialValue);
    const inputRef = useRef<HTMLInputElement>(null);
    const debounceTimerRef = useRef<number | null>(null);
    const wasNonEmptyRef = useRef(initialValue.trim().length > 0);

    useImperativeHandle(
      ref,
      () => ({
        focus: (options?: FocusOptions) => {
          inputRef.current?.focus(options);
        },
        focusAndScroll: () => {
          inputRef.current?.focus();
          scrollElementIntoView(inputRef.current, { block: "center" });
        },
        setValue: (next: string) => {
          if (debounceTimerRef.current !== null) {
            window.clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
          }
          wasNonEmptyRef.current = next.trim().length > 0;
          setValue(next);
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
      onTyping();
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
      }, 400);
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
      <div className="relative mt-4 flex items-center">
        <SearchIcon className="pointer-events-none absolute left-3.5 h-5 w-5 text-label-3" />
        <input
          ref={inputRef}
          type="text"
          inputMode="search"
          enterKeyHint="search"
          value={value}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={t("subtitles.searchPlaceholder")}
          aria-label={t("subtitles.searchPlaceholder")}
          className="search-field"
        />
        {searching ? (
          <Spinner className="absolute right-3.5 h-5 w-5 text-label-3" />
        ) : value ? (
          <button
            type="button"
            onClick={handleClear}
            className="absolute right-0 flex h-11 w-11 items-center justify-center"
            aria-label={t("subtitles.clear")}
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

const SeasonRow = memo(function SeasonRow({
  season,
  selectable = false,
  checked = false,
  onToggle,
  onOpen,
}: {
  season: SubtitleLookup["seasons"][number];
  selectable?: boolean;
  checked?: boolean;
  onToggle?: (seasonNumber: number) => void;
  onOpen: (seasonNumber: number) => void;
}) {
  const { t } = useTranslation();
  const missing = Math.max(0, season.downloaded - season.with_subtitle);
  return (
    <li className="flex items-center">
      {selectable && onToggle && (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={t("subtitles.season", { season: season.season })}
          onClick={() => onToggle(season.season)}
          className="flex h-12 w-12 shrink-0 items-center justify-center pl-2"
        >
          <span
            className={[
              "flex h-6 w-6 items-center justify-center rounded-full transition-all duration-300 ease-spring",
              checked ? "bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
            ].join(" ")}
          >
            {checked && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
          </span>
        </button>
      )}
      <button
        type="button"
        onClick={() => onOpen(season.season)}
        className={`row row-press flex-1 ${selectable ? "pl-1" : ""}`}
      >
        <span className="block min-w-0 flex-1">
          <span className="block text-body text-label">
            {t("subtitles.season", { season: season.season })}
          </span>
          <span className="mt-0.5 block text-footnote text-label-2">
            {t("subtitles.seasonHave", { have: season.with_subtitle, downloaded: season.downloaded })}
          </span>
        </span>
        {missing > 0 ? (
          <span className={`tag ${WAITING_TONE}`}>{t("subtitles.seasonMissing", { count: missing })}</span>
        ) : (
          <StateBadge state="available" />
        )}
        <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
      </button>
    </li>
  );
});

const EpisodeRow = memo(function EpisodeRow({
  episode,
  redoMode,
  selectable,
  checked,
  onToggle,
}: {
  episode: SubtitleEpisode;
  redoMode: boolean;
  selectable: boolean;
  checked: boolean;
  onToggle: (episodeNumber: number) => void;
}) {
  const { t } = useTranslation();
  const label = episodeLabel(episode);

  // One quiet line under the title: what is happening, where it came from, or why not.
  let note = "";
  if (episode.state === "in_progress" && episode.detail) {
    note = t(`subtitles.state.${episode.detail}`, { defaultValue: "" });
  } else if (episode.queue_position) {
    note = t("subtitles.queuePosition", { n: episode.queue_position });
  } else if (episode.state === "available") {
    note =
      redoMode && episode.retranslatable === false
        ? t("subtitles.notRedoable")
        : episode.origin
          ? t(`subtitles.origin.${episode.origin}`)
          : episode.detail
            ? t(`subtitles.reason.${episode.detail}`, { defaultValue: "" })
            : "";
  } else if (episode.detail) {
    note = t(`subtitles.reason.${episode.detail}`, { defaultValue: "" });
  }

  const deemphasized = redoMode && !selectable && episode.state !== "requestable";

  const body = (
    <>
      {selectable && (
        <span
          className={[
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ease-spring",
            checked ? "bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
          ].join(" ")}
        >
          {checked && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
        </span>
      )}
      <span className="block min-w-0 flex-1">
        {label && (
          <span className={`block font-mono text-footnote ${deemphasized ? "text-label-3" : "text-label-2"}`}>
            {label}
          </span>
        )}
        <span className={`block truncate text-body ${deemphasized ? "text-label-2" : "text-label"}`}>
          {episode.title}
        </span>
        {note && (
          <span className={`mt-0.5 block text-footnote ${deemphasized ? "text-label-3" : "text-label-2"}`}>
            {note}
          </span>
        )}
      </span>
      <StateBadge state={episode.state} />
    </>
  );

  return (
    <li>
      {selectable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          onClick={() => {
            if (episode.episode != null) onToggle(episode.episode);
          }}
          className="row row-press"
        >
          {body}
        </button>
      ) : (
        <div className="row">{body}</div>
      )}
    </li>
  );
});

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

const RequestCard = memo(function RequestCard({
  request,
  retrying = false,
  discordConfigured = false,
  owner,
  onRetry,
  onCancel,
  onAskAi,
  onDiscord,
}: {
  request: SubtitleRequestItem;
  retrying?: boolean;
  discordConfigured?: boolean;
  owner: string;
  onRetry: (req: SubtitleRequestItem) => void;
  onCancel: (req: SubtitleRequestItem) => void;
  onAskAi: (req: SubtitleRequestItem) => void;
  onDiscord: (req: SubtitleRequestItem) => void;
}) {
  const { t } = useTranslation();
  const [episodesExpanded, setEpisodesExpanded] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [hasOpenedActions, setHasOpenedActions] = useState(false);
  useEffect(() => {
    if (actionsOpen) setHasOpenedActions(true);
  }, [actionsOpen]);
  const working = ACTIVE_STATUSES.has(request.status);
  const percent =
    request.progress != null
      ? Math.max(0, Math.min(100, Math.round(request.progress)))
      : request.total
        ? Math.round((request.done / request.total) * 100)
        : 0;
  const canCancel = request.can_cancel ?? working;

  const scope = request.whole_show
    ? t("subtitles.wholeShow")
    : request.seasons && request.seasons.length > 1
      ? t("subtitles.seasonsList", { seasons: request.seasons.join(", ") })
      : request.season != null
        ? t("subtitles.season", { season: request.season })
        : t("subtitles.movie");

  // A whole show (or multi-season batch with many episodes) groups by season.
  const perSeason = useMemo(() => {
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
  }, [request]);

  const inlineError = useMemo(() => {
    if (request.error) return request.error;
    for (const ep of request.episodes) {
      if (ep.error) return ep.error;
      if (
        (ep.state === "failed" || ep.state === "errored" || ep.state === "unavailable") &&
        ep.detail
      ) {
        return t(`subtitles.reason.${ep.detail}`, { defaultValue: ep.detail });
      }
    }
    return null;
  }, [request.error, request.episodes, t]);

  const hasProblem =
    PROBLEM_STATUSES.has(request.status) ||
    Boolean(inlineError) ||
    Boolean(request.throughput?.reason);
  const isFailure =
    request.status === "failed" ||
    request.status === "errored" ||
    request.status === "unavailable";

  return (
    <article className="flex h-full flex-col rounded-card bg-surface p-4 transition-colors duration-200 hover:bg-surface-2 sm:p-5">
      <div className="flex gap-3.5">
        <Poster src={request.poster} className="h-24 w-16 rounded-[10px]" />
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-2 text-body font-semibold text-label" title={request.title}>
            {request.title}
          </h3>
          <p className="mt-0.5 text-subhead text-label-2">
            {[request.year, scope].filter(Boolean).join(" · ")}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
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
            <span className="text-label-2">
              {t("subtitles.progress", { done: request.done, total: request.total })}
            </span>
            <span className="font-semibold tabular-nums text-label">{percent}%</span>
          </div>
          <AnimatedProgress
            value={Math.max(2, percent)}
            active={working}
            className="mt-1.5"
            ariaLabel={t("subtitles.progressAria", { title: request.title })}
            toneClass={
              isFailure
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

      {request.media_type === "movie" && request.episodes[0]?.queue_position ? (
        <p className="mt-2 text-footnote text-label-2">
          {t("subtitles.queuePosition", { n: request.episodes[0].queue_position })}
        </p>
      ) : null}

      {(working || request.throughput?.reason) && <WaitNote throughput={request.throughput} />}

      {inlineError && (
        <div
          className={`mt-3 flex items-start gap-2 rounded-[12px] px-3 py-2.5 text-footnote text-label ${
            isFailure ? "bg-danger/[0.1]" : "bg-warning/[0.1]"
          }`}
        >
          <AlertIcon
            className={`mt-px h-4 w-4 shrink-0 ${isFailure ? "text-danger" : "text-warning"}`}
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
          const visibleEpisodes =
            shouldCollapse && !episodesExpanded
              ? request.episodes.slice(0, 6)
              : request.episodes;
          return (
            <div className="mt-3 border-t border-sep pt-3">
              <div className="flex flex-wrap gap-1.5">
                {visibleEpisodes.map((e, i) => {
                  const epProgress =
                    e.progress != null && e.progress > 0 && e.progress < 100
                      ? ` ${Math.round(e.progress)}%`
                      : "";
                  const stateSummary = [
                    t(`subtitles.state.${e.state}`, { defaultValue: e.state }),
                    e.queue_position ? t("subtitles.queuePosition", { n: e.queue_position }) : "",
                    e.error ?? (e.detail ? t(`subtitles.reason.${e.detail}`, { defaultValue: e.detail }) : ""),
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
                      ) : isWorkingState ? (
                        <Spinner className="h-3 w-3 shrink-0" />
                      ) : isWaitingState ? (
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
                })}
              </div>
              {shouldCollapse && (
                <button
                  type="button"
                  aria-expanded={episodesExpanded}
                  onClick={() => setEpisodesExpanded((prev) => !prev)}
                  className="btn btn-sm btn-gray btn-wrap mt-2.5 px-3.5 text-footnote"
                >
                  {episodesExpanded
                    ? t("subtitles.showLessEpisodes")
                    : t("subtitles.showAllEpisodes", { count: request.episodes.length })}
                </button>
              )}
            </div>
          );
        })()
      )}

      {(canCancel || hasProblem) && (
        <div className="mt-3 flex flex-wrap items-stretch gap-2 border-t border-sep pt-3">
          {hasProblem ? (
            <>
              {isFailure ? (
                <button
                  type="button"
                  disabled={retrying}
                  onClick={() => onRetry(request)}
                  aria-label={`${t("common.retry")} — ${request.title}`}
                  className="btn btn-filled btn-wrap min-w-0 flex-1 gap-1.5 px-4"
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
                  onClick={() => onAskAi(request)}
                  className="btn btn-tinted btn-wrap min-w-0 flex-1 gap-1.5 px-4"
                >
                  <ChatIcon className="h-4 w-4 shrink-0" />
                  <span>{t("subtitles.askAi")}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setActionsOpen(true)}
                aria-haspopup="dialog"
                aria-expanded={actionsOpen}
                aria-label={`${t("common.moreActions")} — ${request.title}`}
                className="btn btn-gray btn-wrap min-w-0 max-w-full gap-1.5 px-4"
              >
                <MoreHorizontalIcon className="h-4 w-4 shrink-0" />
                <span>{t("common.moreActions")}</span>
              </button>
              {(hasOpenedActions || actionsOpen) && (
                <Suspense fallback={null}>
                  <Sheet
                    open={actionsOpen}
                    onClose={() => setActionsOpen(false)}
                    title={t("common.actionsSheetTitle", { title: request.title })}
                  >
                    <div className="flex flex-col gap-2.5 pt-1">
                      {isFailure && (
                        <button
                          type="button"
                          onClick={() => {
                            setActionsOpen(false);
                            onAskAi(request);
                          }}
                          className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                        >
                          <ChatIcon className="h-4 w-4 shrink-0 text-label-2" />
                          <span>{t("subtitles.askAi")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setActionsOpen(false);
                          onDiscord(request);
                        }}
                        className="btn btn-gray btn-wrap w-full justify-start gap-3 px-4 text-left"
                      >
                        {discordConfigured ? (
                          <DiscordIcon className="h-4 w-4 shrink-0 text-label-2" />
                        ) : (
                          <SendIcon className="h-4 w-4 shrink-0 text-label-2" />
                        )}
                        <span>
                          {discordConfigured
                            ? t("subtitles.messageDiscord")
                            : t("subtitles.messageOwner", { owner })}
                        </span>
                      </button>
                      {canCancel && (
                        <button
                          type="button"
                          onClick={() => {
                            setActionsOpen(false);
                            onCancel(request);
                          }}
                          className="btn btn-destructive btn-wrap w-full justify-start gap-3 px-4 text-left"
                        >
                          <XIcon className="h-4 w-4 shrink-0" />
                          <span>{t("subtitles.cancelRequest")}</span>
                        </button>
                      )}
                    </div>
                  </Sheet>
                </Suspense>
              )}
            </>
          ) : canCancel ? (
            <button
              type="button"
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
