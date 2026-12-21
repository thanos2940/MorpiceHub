import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import {
  api,
  isAbortError,
  peekApiCache,
  subscribeApiCache,
  subscribeApiTransport,
  type AdminApprovalItem,
  type AdminApprovalsResponse,
  type AdminEscalation,
  type AdminOverview,
  type AdminQuotaUser,
  type AdminQuotasResponse,
  type AdminRequest,
  type AdminSessionsResponse,
  type AdminUser,
  type DownloadItem,
  type DownloadTelemetry,
  type GetRequestOptions,
  type IntegrationDiagnostic,
  type PlexLibrariesResponse,
  type PlexLibrarySection,
  type QuotaMeter,
  type SharedMutationItem,
} from "../api";
import { useAuth } from "../auth";
import {
  AlertIcon,
  BookmarkIcon,
  ChatIcon,
  CheckIcon,
  DownloadIcon,
  FlameIcon,
  ChevronDown,
  HistoryIcon,
  InfoIcon,
  PlayIcon,
  RefreshIcon,
  SendIcon,
  SlidersIcon,
  Spinner,
  XIcon,
} from "../components/Icons";
import { EmptyState } from "../components/EmptyState";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { BarButton, NavBar } from "../components/NavBar";
import { Poster } from "../components/Poster";
import { PullToRefresh } from "../components/PullToRefresh";
import { QuotaMeterRow } from "../components/QuotaMeterRow";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { ConfirmSheet } from "../components/Sheet";
import { Sheet } from "../components/Sheet";
import { SidebarSlot } from "../components/SidebarSlot";
import { AdminCardSkeleton, RowsSkeleton, StatusGridSkeleton } from "../components/Skeleton";
import { useStuckCopy } from "../components/StuckNotice";
import { Switch } from "../components/Switch";
import { Toast, type ToastData } from "../components/Toast";
import {
  canBlocklistDownload,
  canResumeDownload,
  getDownloadItemKey,
  useDownloadRemediation,
} from "../hooks/useDownloadRemediation";
import { usePolling } from "../hooks/usePolling";
import {
  formatMutationTitle,
  resolveAdminError,
  resolvePlexLibrariesError,
  resolveProbeError,
  type ResolvedAdminError,
} from "../utils/adminLocalization";
import {
  getActiveDownloadSpeed,
  getCleanMediaTitle,
  humanEtaLabel,
  isIdleDownloadState,
} from "../utils/media";
import {
  formatIntegrationName,
  isCompositeDegradedKeyInMaintenance,
  localizeDownloadState,
  resolveArrServiceState,
  resolveTelemetryState,
} from "../utils/statusMappers";

export function getAdminDownloadDisplay(
  item: Pick<
    DownloadItem,
    "progress" | "download_speed_human" | "eta_human" | "size_human" | "state" | "stuck"
  >,
  lang: "el" | "en",
  t: TFunction,
) {
  const pct = Math.max(0, Math.min(100, Number(item.progress || 0)));
  const activeSpeed = getActiveDownloadSpeed(item.download_speed_human);
  const eta = humanEtaLabel(item.eta_human, lang);
  const stateLabel = localizeDownloadState(item.state, t);
  const isImporting =
    !item.stuck &&
    ["importing", "importpending"].includes(String(item.state || "").trim().toLowerCase());
  const isIdle =
    !isImporting &&
    isIdleDownloadState({
      progress: item.progress,
      speed: item.download_speed_human,
      stuck: item.stuck,
    });
  const metadataLine =
    [activeSpeed, eta, item.size_human].filter(Boolean).join(" · ") || stateLabel;
  const badgeClass = item.stuck
    ? "tag-amber"
    : isImporting
      ? "tag-blue"
      : isIdle
        ? "tag-gray"
        : "tag-orange";
  const badgeLabel = item.stuck
    ? t("status.stuck.badge")
    : isImporting || isIdle
      ? stateLabel
      : `${Math.round(pct)}%`;

  return {
    pct,
    activeSpeed,
    eta,
    stateLabel,
    isImporting,
    isIdle,
    metadataLine,
    badgeClass,
    badgeLabel,
  };
}

type Tab =
  | "escalations"
  | "approvals"
  | "downloads"
  | "streams"
  | "quotas"
  | "users"
  | "mutations"
  | "requests"
  | "integrations";

type EscalationFilter = "all" | "open" | "resolved";

type PendingAdminConfirm =
  | { kind: "reject_approval"; item: AdminApprovalItem; note: string }
  | { kind: "blocklist_download"; item: DownloadItem; cleanTitle: string }
  | { kind: "revert_mutation"; item: SharedMutationItem };

type SectionItem = {
  key: Tab;
  label: string;
  count?: number;
  degraded?: boolean;
  tone?: "warning" | "accent" | "danger" | "neutral";
};

type SectionGroup = {
  id: string;
  label: string;
  items: SectionItem[];
};

const VALID_TABS: Tab[] = [
  "escalations",
  "approvals",
  "downloads",
  "streams",
  "quotas",
  "users",
  "mutations",
  "requests",
  "integrations",
];

const CARD_TABS = new Set<Tab>([
  "escalations",
  "approvals",
  "downloads",
  "streams",
  "quotas",
  "mutations",
]);

const LIVE_TABS = new Set<Tab>(["streams", "downloads", "integrations"]);
const INTEGRATION_DEPENDENT_TABS: Record<string, readonly Tab[]> = {
  plex: ["users"],
  tautulli: ["streams"],
  radarr: ["downloads"],
  sonarr: ["downloads"],
  pulsarr: ["approvals", "quotas"],
  qbittorrent: ["downloads"],
};
const LIVE_ACTIVE_POLL_MS = 10_000;
const LIVE_IDLE_POLL_MS = 45_000;
const OVERVIEW_POLL_MS = 60_000;

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : true,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    setIsDesktop(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return isDesktop;
}

function AdminPanelContainer({
  isDesktop,
  tab,
  children,
}: {
  isDesktop: boolean;
  tab: Tab;
  children: ReactNode;
}) {
  if (isDesktop) {
    return (
      <div
        role="tabpanel"
        id={`admin-panel-${tab}`}
        aria-labelledby={`admin-tab-${tab}`}
        className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8"
      >
        {children}
      </div>
    );
  }
  return (
    <section
      id={`admin-panel-${tab}`}
      aria-labelledby={`admin-tab-${tab}`}
      className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8"
    >
      {children}
    </section>
  );
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const dateOnlyFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatDateTime(iso: string | null | undefined, lang: "el" | "en"): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = dateTimeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    dateTimeFormatters.set(locale, fmt);
  }
  return fmt.format(d);
}

export function formatDateOnly(iso: string | null | undefined, lang: "el" | "en"): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = dateOnlyFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
    });
    dateOnlyFormatters.set(locale, fmt);
  }
  return fmt.format(d);
}

/** Localized primary message only (see resolveAdminError for the diagnostic split). */
export function resolveAdminErrorMessage(
  err: unknown,
  t: TFunction,
  fallback: string,
): string {
  return resolveAdminError(err, t, fallback).message;
}

export function shouldAutoRouteToApprovals(
  overview: Pick<AdminOverview, "open_escalations" | "pending_approvals"> | null | undefined,
): boolean {
  if (!overview) return false;
  return (overview.open_escalations ?? 0) === 0 && (overview.pending_approvals ?? 0) > 0;
}

export default function AdminPage() {
  const { t, i18n } = useTranslation();
  const { sessionExpired } = useAuth();
  const getStuckCopy = useStuckCopy();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const [initialCache] = useState(() => ({
    overview: peekApiCache<AdminOverview>("/admin/overview"),
    escalations: peekApiCache<{ escalations: AdminEscalation[] }>("/admin/escalations"),
    approvals: peekApiCache<AdminApprovalsResponse>("/admin/approvals"),
    downloads: peekApiCache<DownloadTelemetry>("/admin/downloads"),
    sessions: peekApiCache<AdminSessionsResponse>("/admin/sessions"),
    quotas: peekApiCache<AdminQuotasResponse>("/admin/quotas"),
    mutations: peekApiCache<{ mutations: SharedMutationItem[] }>("/admin/shared-mutations"),
    requests: peekApiCache<{ requests: AdminRequest[] }>("/admin/requests"),
    users: peekApiCache<{ users: AdminUser[] }>("/admin/users"),
    libraries: peekApiCache<PlexLibrariesResponse>("/admin/plex/libraries"),
    integrations: peekApiCache<Record<string, IntegrationDiagnostic>>("/status/integrations"),
  }));

  const initialTabParam = searchParams.get("tab") as Tab | null;
  const hasExplicitInitialTab = Boolean(initialTabParam && VALID_TABS.includes(initialTabParam));
  const autoRoutedRef = useRef(hasExplicitInitialTab);
  const userPickedTabRef = useRef(false);

  const [tab, setTab] = useState<Tab>(() => {
    if (initialTabParam && VALID_TABS.includes(initialTabParam)) {
      return initialTabParam;
    }
    return shouldAutoRouteToApprovals(initialCache.overview) ? "approvals" : "escalations";
  });

  useEffect(() => {
    const param = searchParams.get("tab") as Tab | null;
    if (param && VALID_TABS.includes(param)) {
      autoRoutedRef.current = true;
      if (param !== tab) {
        setTab(param);
      }
    }
  }, [searchParams, tab]);

  const selectTab = (next: Tab) => {
    userPickedTabRef.current = true;
    autoRoutedRef.current = true;
    setTab(next);
    setSearchParams({ tab: next }, { replace: true });
  };

  const [overview, setOverview] = useState<AdminOverview | null>(() => initialCache.overview ?? null);

  useEffect(() => {
    if (!overview || autoRoutedRef.current || userPickedTabRef.current) return;
    autoRoutedRef.current = true;
    if (shouldAutoRouteToApprovals(overview)) {
      setTab("approvals");
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("tab", "approvals");
          return next;
        },
        { replace: true },
      );
    }
  }, [overview, setSearchParams]);
  const [escalations, setEscalations] = useState<AdminEscalation[]>(
    () => initialCache.escalations?.escalations ?? [],
  );
  const [escalationFilter, setEscalationFilter] = useState<EscalationFilter>("all");
  const [approvals, setApprovals] = useState<AdminApprovalItem[]>(
    () => initialCache.approvals?.approvals ?? [],
  );
  const [approvalsConfigured, setApprovalsConfigured] = useState(
    () => initialCache.approvals?.configured ?? true,
  );
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);

  const [downloads, setDownloads] = useState<DownloadTelemetry | null>(
    () => initialCache.downloads ?? null,
  );
  const [sessionsData, setSessionsData] = useState<AdminSessionsResponse | null>(
    () => initialCache.sessions ?? null,
  );

  const [quotas, setQuotas] = useState<AdminQuotaUser[]>(() => initialCache.quotas?.users ?? []);
  const [quotasConfigured, setQuotasConfigured] = useState(
    () => initialCache.quotas?.configured ?? true,
  );
  const [quotasMaintenance, setQuotasMaintenance] = useState(
    () => Boolean(initialCache.quotas?.maintenance),
  );
  const [quotasDegraded, setQuotasDegraded] = useState<Record<string, string>>(
    () => (initialCache.quotas?.maintenance ? {} : (initialCache.quotas?.degraded ?? {})),
  );

  const [mutations, setMutations] = useState<SharedMutationItem[]>(
    () => initialCache.mutations?.mutations ?? [],
  );
  const [revertingId, setRevertingId] = useState<number | null>(null);

  const [requests, setRequests] = useState<AdminRequest[]>(() => initialCache.requests?.requests ?? []);
  const [users, setUsers] = useState<AdminUser[]>(() => initialCache.users?.users ?? []);
  const [updatingUserId, setUpdatingUserId] = useState<number | null>(null);

  const [integrations, setIntegrations] = useState<
    Record<string, IntegrationDiagnostic>
  >(() => initialCache.integrations ?? {});
  const [testingService, setTestingService] = useState<string | null>(null);
  const [togglingMaintenance, setTogglingMaintenance] = useState<string | null>(null);
  const [resettingBreaker, setResettingBreaker] = useState<string | null>(null);
  const [forceRefreshingIntegrations, setForceRefreshingIntegrations] = useState(false);

  const [loadedTabs, setLoadedTabs] = useState<Set<Tab>>(() => {
    const initial = new Set<Tab>();
    if (initialCache.escalations) initial.add("escalations");
    if (initialCache.approvals) initial.add("approvals");
    if (initialCache.downloads) initial.add("downloads");
    if (initialCache.sessions) initial.add("streams");
    if (initialCache.quotas) initial.add("quotas");
    if (initialCache.mutations) initial.add("mutations");
    if (initialCache.requests) initial.add("requests");
    if (initialCache.users) initial.add("users");
    if (initialCache.integrations) initial.add("integrations");
    return initial;
  });
  const loadedTabsRef = useRef(loadedTabs);
  loadedTabsRef.current = loadedTabs;
  const [tabLoading, setTabLoading] = useState(false);
  const [tabErrors, setTabErrors] = useState<Partial<Record<Tab, ResolvedAdminError>>>({});
  const [refreshing, setRefreshing] = useState(false);

  const replyDraftsRef = useRef<Record<number, string>>({});
  const [savingId, setSavingId] = useState<number | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingAdminConfirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Invite & onboarding library state
  const [libraries, setLibraries] = useState<PlexLibrarySection[]>(
    () => initialCache.libraries?.libraries ?? [],
  );
  const [selectedLibs, setSelectedLibs] = useState<Set<number>>(
    () =>
      new Set(
        (initialCache.libraries?.libraries ?? [])
          .filter((lib) => lib.default_selected)
          .map((lib) => lib.id),
      ),
  );
  const [emailConfigured, setEmailConfigured] = useState(
    () => initialCache.libraries?.email_configured ?? false,
  );
  const [librariesError, setLibrariesError] = useState<ResolvedAdminError | null>(() =>
    initialCache.libraries?.libraries_error
      ? resolvePlexLibrariesError(initialCache.libraries.libraries_error, t)
      : null,
  );
  const [retryingLibraries, setRetryingLibraries] = useState(false);
  const librariesReqIdRef = useRef(0);

  const applyLibrariesResponse = useCallback(
    (res: PlexLibrariesResponse) => {
      setLibraries(res.libraries);
      setEmailConfigured(res.email_configured);
      setLibrariesError(
        res.libraries_error ? resolvePlexLibrariesError(res.libraries_error, t) : null,
      );
      setSelectedLibs((prev) =>
        prev.size > 0
          ? prev
          : new Set(
              res.libraries
                .filter((lib) => lib.default_selected)
                .map((lib) => lib.id),
            ),
      );
    },
    [t],
  );

  useEffect(() => {
    return subscribeApiCache<AdminOverview>("/admin/overview", (ov) => {
      if (ov) setOverview(ov);
    });
  }, []);

  const loadOverview = useCallback(
    async (
      force = false,
      signal?: AbortSignal,
      revalidate?: GetRequestOptions["revalidate"],
    ) => {
      try {
        const opts: GetRequestOptions | undefined =
          force || signal || revalidate
            ? {
                ...(force ? { force: true } : {}),
                ...(signal ? { signal } : {}),
                ...(revalidate ? { revalidate } : {}),
              }
            : undefined;
        const ov = await api.adminOverview(opts);
        if (!signal?.aborted) setOverview(ov);
      } catch {
        /* Overview bar is supplementary; tab requests surface explicit errors. */
      }
    },
    [],
  );

  const tabAbortRef = useRef<AbortController | null>(null);
  const tabReqIdRef = useRef(0);

  const loadTab = useCallback(
    async (
      targetTab: Tab,
      force = false,
      signal?: AbortSignal,
      silent = false,
      revalidate?: GetRequestOptions["revalidate"],
    ) => {
      tabAbortRef.current?.abort();
      const controller = new AbortController();
      tabAbortRef.current = controller;
      const reqId = ++tabReqIdRef.current;

      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }

      const opts: GetRequestOptions = {
        ...(force ? { force: true } : {}),
        signal: controller.signal,
        ...(revalidate ? { revalidate } : {}),
      };
      const isStale = () => reqId !== tabReqIdRef.current || controller.signal.aborted;

      if (!silent) {
        setTabLoading(true);
        if (!loadedTabsRef.current.has(targetTab)) {
          setTabErrors((prev) => {
            if (!(targetTab in prev)) return prev;
            const next = { ...prev };
            delete next[targetTab];
            return next;
          });
        }
      }
      try {
        if (targetTab === "escalations") {
          const e = await api.escalations(opts);
          if (isStale()) return;
          setEscalations(e.escalations);
        } else if (targetTab === "approvals") {
          const a = await api.adminApprovals(opts);
          if (isStale()) return;
          setApprovalsConfigured(a.configured);
          setApprovals(a.approvals ?? []);
        } else if (targetTab === "downloads") {
          const d = await api.adminDownloads(opts);
          if (isStale()) return;
          setDownloads(d);
        } else if (targetTab === "streams") {
          const s = await api.adminSessions(opts);
          if (isStale()) return;
          setSessionsData(s);
        } else if (targetTab === "quotas") {
          const q = await api.adminQuotas(opts);
          if (isStale()) return;
          setQuotasConfigured(q.configured);
          setQuotasMaintenance(Boolean(q.maintenance));
          setQuotas(q.users ?? []);
          setQuotasDegraded(q.maintenance ? {} : (q.degraded ?? {}));
        } else if (targetTab === "mutations") {
          const m = await api.adminSharedMutations(opts);
          if (isStale()) return;
          setMutations(m.mutations ?? []);
        } else if (targetTab === "requests") {
          const r = await api.requestAudit(opts);
          if (isStale()) return;
          setRequests(r.requests);
        } else if (targetTab === "users") {
          const libReqId = ++librariesReqIdRef.current;
          const [uRes, lRes] = await Promise.allSettled([
            api.adminUsers(opts),
            api.plexLibraries(opts),
          ]);
          if (isStale()) return;
          if (uRes.status === "fulfilled") {
            setUsers(uRes.value.users);
          } else {
            throw uRes.reason;
          }
          if (libReqId === librariesReqIdRef.current) {
            if (lRes.status === "fulfilled") {
              applyLibrariesResponse(lRes.value);
            } else if (!isAbortError(lRes.reason)) {
              setLibrariesError(
                resolveAdminError(lRes.reason, t, t("admin.errors.plex_libraries_failed")),
              );
            }
          }
        } else if (targetTab === "integrations") {
          const i = await api.integrations(force, {
            signal: controller.signal,
            ...(revalidate ? { revalidate } : {}),
          });
          if (isStale()) return;
          setIntegrations(i);
        }
        if (isStale()) return;
        setLoadedTabs((prev) => (prev.has(targetTab) ? prev : new Set([...prev, targetTab])));
        setTabErrors((prev) => {
          if (!(targetTab in prev)) return prev;
          const next = { ...prev };
          delete next[targetTab];
          return next;
        });
      } catch (err) {
        if (isAbortError(err) || isStale()) return;
        const resolved = resolveAdminError(err, t, t("admin.loadError"));
        setTabErrors((prev) => ({ ...prev, [targetTab]: resolved }));
        if (force) {
          setToast({
            id: `admin-load-err-${Date.now()}`,
            type: "error",
            title: t("common.error"),
            message: resolved.message,
            diagnostic: resolved.diagnostic,
          });
        }
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
        if (tabAbortRef.current === controller) {
          tabAbortRef.current = null;
        }
        if (!silent) {
          if (reqId === tabReqIdRef.current && !controller.signal.aborted) {
            setTabLoading(false);
          }
        }
      }
    },
    [applyLibrariesResponse, t],
  );

  const downloadsDegradedServices = Object.keys(downloads?.degraded ?? {})
    .map(formatIntegrationName)
    .join(", ");
  const isLiveTab = LIVE_TABS.has(tab);
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const pollOverview = useCallback(
    async (signal: AbortSignal) => {
      await loadOverview(false, signal, "await");
    },
    [loadOverview],
  );

  usePolling(pollOverview, {
    activeMs: OVERVIEW_POLL_MS,
    enabled: !sessionExpired,
  });

  const prevTabRef = useRef<Tab | null>(null);
  useEffect(() => {
    const prev = prevTabRef.current;
    prevTabRef.current = tab;
    if (LIVE_TABS.has(tab)) {
      // Switching directly between two live tabs keeps `usePolling` enabled,
      // so trigger an immediate fetch for the newly selected live tab.
      if (prev !== null && prev !== tab && LIVE_TABS.has(prev)) {
        void loadTab(tab);
      }
      return;
    }
    void loadTab(tab);
    return () => {
      tabReqIdRef.current += 1;
      tabAbortRef.current?.abort();
      tabAbortRef.current = null;
    };
  }, [tab, loadTab]);

  const pollLiveTab = useCallback(
    async (signal: AbortSignal) => {
      const current = tabRef.current;
      if (!LIVE_TABS.has(current)) return;
      await loadTab(current, false, signal, loadedTabsRef.current.has(current), "await");
    },
    [loadTab],
  );

  const isLiveActive =
    (tab === "streams" &&
      ((sessionsData?.sessions.length ?? 0) > 0 ||
        (sessionsData?.server_load?.stream_count ?? 0) > 0)) ||
    (tab === "downloads" && (downloads?.downloads.length ?? 0) > 0);

  usePolling(pollLiveTab, {
    activeMs: LIVE_ACTIVE_POLL_MS,
    idleMs: LIVE_IDLE_POLL_MS,
    isActive: isLiveActive,
    enabled: isLiveTab && !sessionExpired,
  });

  const refreshActiveTab = useCallback(async () => {
    await Promise.all([loadOverview(true), loadTab(tab, true)]);
  }, [loadOverview, loadTab, tab]);

  // Live tabs are pulled forward by usePolling; non-live tabs and the overview
  // summary reload directly when connectivity recovers.
  useEffect(() => {
    return subscribeApiTransport((event) => {
      if (event.type !== "reconnect") return;
      void loadOverview();
      const current = tabRef.current;
      if (!LIVE_TABS.has(current)) {
        void loadTab(current);
      }
    });
  }, [loadOverview, loadTab]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await refreshActiveTab();
    } finally {
      setRefreshing(false);
    }
  };

  const handleForceRefreshIntegrations = async () => {
    if (forceRefreshingIntegrations) return;
    setForceRefreshingIntegrations(true);
    try {
      const fresh = await api.integrations(true);
      setIntegrations(fresh);
      setLoadedTabs((prev) => new Set([...prev, "integrations"]));
      void loadOverview(true);
    } catch (err) {
      const resolved = resolveAdminError(err, t, t("admin.loadError"));
      setToast({
        id: `int-refresh-err-${Date.now()}`,
        type: "error",
        title: t("common.error"),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setForceRefreshingIntegrations(false);
    }
  };

  const onIntegrationActionComplete = useCallback(
    (service: string) => {
      const normalized = service.trim().toLowerCase();
      const affectedTabs: Tab[] = [
        "mutations",
        ...(INTEGRATION_DEPENDENT_TABS[normalized] ?? []),
      ];
      setTabErrors((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const affected of affectedTabs) {
          if (affected in next) {
            delete next[affected];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      if (normalized === "plex") {
        setLibrariesError(null);
      }
      void loadOverview(true);
    },
    [loadOverview],
  );

  const handleTestIntegration = async (service: string) => {
    if (testingService) return;
    setTestingService(service);
    try {
      const res = await api.testIntegration(service);
      const updated: IntegrationDiagnostic = {
        configured: res.configured,
        reachable: res.reachable,
        maintenance: res.maintenance,
        latency_ms: res.latency_ms,
        status_code: res.status_code,
        error: res.error,
        error_code: res.error_code,
        checked_at: res.checked_at,
        circuit_breaker: res.circuit_breaker,
      };
      setIntegrations((prev) => ({ ...prev, [service]: updated }));
      const label = formatIntegrationName(service);
      if (res.reachable) {
        setToast({
          id: `int-test-ok-${service}-${Date.now()}`,
          type: "success",
          title: label,
          message:
            res.latency_ms != null
              ? t("admin.integrationDiag.testSuccess", { service: label, ms: res.latency_ms })
              : t("admin.integrationDiag.testSuccessNoLatency", { service: label }),
        });
      } else {
        const probeErr = resolveProbeError(res, t);
        setToast({
          id: `int-test-fail-${service}-${Date.now()}`,
          type: "error",
          title: t("admin.integrationDiag.testFailed", { service: label }),
          message: probeErr.message,
          diagnostic: probeErr.diagnostic,
        });
      }
      onIntegrationActionComplete(service);
    } catch (err) {
      const resolved = resolveAdminError(err, t, t("admin.loadError"));
      setToast({
        id: `int-test-err-${service}-${Date.now()}`,
        type: "error",
        title: t("common.error"),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setTestingService(null);
    }
  };

  const handleToggleMaintenance = async (service: string, next: boolean) => {
    if (togglingMaintenance) return;
    setTogglingMaintenance(service);
    try {
      const res = await api.setIntegrationMaintenance(service, next);
      setIntegrations((prev) => ({ ...prev, [service]: res.status }));
      const label = formatIntegrationName(service);
      setToast({
        id: `int-maint-${service}-${Date.now()}`,
        type: next ? "info" : "success",
        title: label,
        message: next
          ? t("admin.integrationDiag.maintenanceEnabled", { service: label })
          : t("admin.integrationDiag.maintenanceDisabled", { service: label }),
      });
      onIntegrationActionComplete(service);
    } catch (err) {
      const label = formatIntegrationName(service);
      const resolved = resolveAdminError(err, t, t("admin.loadError"));
      setToast({
        id: `int-maint-err-${service}-${Date.now()}`,
        type: "error",
        title: t("admin.integrationDiag.maintenanceError", { service: label }),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setTogglingMaintenance(null);
    }
  };

  const handleResetBreaker = async (service: string) => {
    if (resettingBreaker) return;
    setResettingBreaker(service);
    try {
      const res = await api.resetIntegrationBreaker(service);
      setIntegrations((prev) => ({ ...prev, [service]: res.status }));
      const label = formatIntegrationName(service);
      if (res.status.reachable) {
        setToast({
          id: `int-reset-ok-${service}-${Date.now()}`,
          type: "success",
          title: label,
          message: t("admin.integrationDiag.breakerResetSuccess", { service: label }),
        });
      } else if (res.status.maintenance || !res.status.configured) {
        setToast({
          id: `int-reset-closed-${service}-${Date.now()}`,
          type: "info",
          title: label,
          message: t("admin.integrationDiag.breakerResetClosed", { service: label }),
        });
      } else {
        const probeErr = resolveProbeError(res.status, t);
        setToast({
          id: `int-reset-fail-${service}-${Date.now()}`,
          type: "error",
          title: t("admin.integrationDiag.breakerResetUnreachable", { service: label }),
          message: probeErr.message,
          diagnostic: probeErr.diagnostic,
        });
      }
      onIntegrationActionComplete(service);
    } catch (err) {
      const label = formatIntegrationName(service);
      const resolved = resolveAdminError(err, t, t("admin.loadError"));
      setToast({
        id: `int-reset-err-${service}-${Date.now()}`,
        type: "error",
        title: t("admin.integrationDiag.breakerResetError", { service: label }),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setResettingBreaker(null);
    }
  };

  const updateEscalation = useCallback(
    async (id: number, status: string, reply: string): Promise<boolean> => {
      const replyText = reply.trim();
      setSavingId(id);
      setToast(null);
      try {
        const res = await api.updateEscalation(id, status, replyText || undefined);
        setEscalations((prev) =>
          prev.map((e) =>
            e.id === id
              ? {
                  ...e,
                  status,
                  admin_reply: res.admin_reply ?? (replyText || e.admin_reply),
                  replied_at: res.replied_at ?? e.replied_at,
                }
              : e,
          ),
        );
        delete replyDraftsRef.current[id];
        setToast({
          id: `esc-${Date.now()}-${id}`,
          type: "success",
          title:
            status === "resolved"
              ? t("admin.escalationResolvedToast")
              : t("admin.escalationAcknowledgedToast"),
          message: replyText || `#${id}`,
        });
        void loadOverview();
        return true;
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.escalationUpdateFailed"));
        setToast({
          id: `esc-err-${Date.now()}-${id}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
        return false;
      } finally {
        setSavingId((cur) => (cur === id ? null : cur));
      }
    },
    [t, loadOverview],
  );

  const handleUpdateEscalation = useCallback(
    (id: number, status: string, reply: string): Promise<boolean> => {
      return updateEscalation(id, status, reply);
    },
    [updateEscalation],
  );

  const handleApprovalDecision = useCallback(
    async (
      item: AdminApprovalItem,
      decision: "approve" | "reject",
      note = "",
      inlineOnError = false,
    ): Promise<boolean> => {
      const notes = note.trim() || undefined;
      setDecidingApprovalId(item.id);
      setToast(null);
      if (inlineOnError) setConfirmError(null);
      try {
        if (decision === "approve") {
          await api.approvePulsarrRequest(item.id, notes);
        } else {
          await api.rejectPulsarrRequest(item.id, notes);
        }
        setApprovals((prev) => prev.filter((a) => a.id !== item.id));
        setToast({
          id: `appr-${Date.now()}-${item.id}`,
          type: "success",
          title:
            decision === "approve"
              ? t("admin.ops.approvedToast")
              : t("admin.ops.rejectedToast"),
          message: item.title,
        });
        void loadOverview();
        return true;
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.ops.approvalFailed"));
        if (inlineOnError) {
          setConfirmError(resolved.message);
        } else {
          setToast({
            id: `appr-err-${Date.now()}-${item.id}`,
            type: "error",
            title: t("common.error"),
            message: resolved.message,
            diagnostic: resolved.diagnostic,
          });
        }
        return false;
      } finally {
        setDecidingApprovalId(null);
      }
    },
    [t, loadOverview],
  );

  const handleApproveItem = useCallback(
    (item: AdminApprovalItem, note: string) => {
      void handleApprovalDecision(item, "approve", note);
    },
    [handleApprovalDecision],
  );

  const handleRequestRejectApproval = useCallback(
    (item: AdminApprovalItem, note: string) => {
      setConfirmError(null);
      setPendingConfirm({ kind: "reject_approval", item, note });
    },
    [],
  );

  const {
    remediate: handleDownloadAction,
    isActionBusy: isDownloadActionBusy,
    isItemBusy: isDownloadItemBusy,
  } = useDownloadRemediation({
    onToast: setToast,
    onRefresh: () => Promise.all([loadTab("downloads", true), loadOverview()]),
  });

  const handleRevertMutation = async (
    item: SharedMutationItem,
    inlineOnError = false,
  ): Promise<boolean> => {
    setRevertingId(item.id);
    setToast(null);
    if (inlineOnError) setConfirmError(null);
    try {
      await api.revertSharedMutation(item.id);
      setToast({
        id: `rev-${Date.now()}-${item.id}`,
        type: "success",
        title: t("admin.ops.revertedToast"),
        message: item.title,
      });
      await loadTab("mutations", true);
      return true;
    } catch (err) {
      const resolved = resolveAdminError(err, t, t("admin.ops.revertFailed"));
      if (inlineOnError) {
        setConfirmError(resolved.message);
      } else {
        setToast({
          id: `rev-err-${Date.now()}-${item.id}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      }
      return false;
    } finally {
      setRevertingId(null);
    }
  };

  const handleConfirmAdminAction = async () => {
    if (!pendingConfirm) return;
    let ok = false;
    if (pendingConfirm.kind === "reject_approval") {
      ok = await handleApprovalDecision(pendingConfirm.item, "reject", pendingConfirm.note, true);
    } else if (pendingConfirm.kind === "blocklist_download") {
      setConfirmError(null);
      ok = await handleDownloadAction(pendingConfirm.item, "blocklist_and_research", {
        onError: setConfirmError,
      });
    } else if (pendingConfirm.kind === "revert_mutation") {
      ok = await handleRevertMutation(pendingConfirm.item, true);
    }
    if (ok) {
      setPendingConfirm(null);
      setConfirmError(null);
    }
  };

  const handleToggleCanRequest = useCallback(
    async (target: AdminUser, next: boolean) => {
      setUpdatingUserId(target.id);
      setToast(null);
      try {
        const res = await api.updateAdminUser(target.id, { can_request: next });
        setUsers((prev) => prev.map((u) => (u.id === target.id ? res.user : u)));
        setToast({
          id: `user-${Date.now()}-${target.id}`,
          type: "success",
          title: target.username,
          message: next
            ? t("admin.ops.canRequestEnabled")
            : t("admin.ops.canRequestDisabled"),
        });
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.ops.userUpdateFailed"));
        setToast({
          id: `user-err-${Date.now()}-${target.id}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        setUpdatingUserId(null);
      }
    },
    [t],
  );

  const toggleLibrary = useCallback((id: number) => {
    setSelectedLibs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleRetryLibraries = useCallback(async () => {
    const libReqId = ++librariesReqIdRef.current;
    setRetryingLibraries(true);
    try {
      const res = await api.plexLibraries({ force: true });
      if (libReqId !== librariesReqIdRef.current) return;
      applyLibrariesResponse(res);
    } catch (err) {
      if (isAbortError(err) || libReqId !== librariesReqIdRef.current) return;
      setLibrariesError(resolveAdminError(err, t, t("admin.errors.plex_libraries_failed")));
    } finally {
      if (libReqId === librariesReqIdRef.current) {
        setRetryingLibraries(false);
      }
    }
  }, [applyLibrariesResponse, t]);

  const { openEscalationsCount, resolvedEscalationsCount } = useMemo(() => {
    let open = 0;
    let resolved = 0;
    for (const e of escalations) {
      if (e.status === "resolved") resolved++;
      else open++;
    }
    return { openEscalationsCount: open, resolvedEscalationsCount: resolved };
  }, [escalations]);

  const filteredEscalations = useMemo(() => {
    if (escalationFilter === "all") return escalations;
    if (escalationFilter === "open") return escalations.filter((e) => e.status !== "resolved");
    return escalations.filter((e) => e.status === "resolved");
  }, [escalations, escalationFilter]);

  const isDesktop = useIsDesktop();
  const [sectionSheetOpen, setSectionSheetOpen] = useState(false);
  useEffect(() => {
    if (isDesktop) setSectionSheetOpen(false);
  }, [isDesktop]);

  const {
    degradedKeys,
    degradedNames,
    approvalsDegraded,
    downloadsDegraded,
    streamsDegraded,
  } = useMemo(() => {
    const degradedMap = overview
      ? Object.fromEntries(
          Object.entries(overview.degraded ?? {}).filter(
            ([key]) =>
              !overview.services?.[key]?.maintenance &&
              !isCompositeDegradedKeyInMaintenance(key, overview.services),
          ),
        )
      : {};
    const keys = Object.keys(degradedMap);
    const names = keys
      .map((k) => k.charAt(0).toUpperCase() + k.slice(1))
      .join(", ");
    return {
      degradedKeys: keys,
      degradedNames: names,
      approvalsDegraded: "pulsarr" in degradedMap,
      downloadsDegraded:
        "downloads" in degradedMap ||
        "radarr" in degradedMap ||
        "sonarr" in degradedMap ||
        "qbittorrent" in degradedMap,
      streamsDegraded: "tautulli" in degradedMap,
    };
  }, [overview]);

  const { sectionGroups, tabs, tabIndexByKey } = useMemo(() => {
    const groups: SectionGroup[] = [
      {
        id: "inbox",
        label: t("admin.groups.inbox"),
        items: [
          {
            key: "escalations",
            label: t("admin.escalations"),
            count: overview?.open_escalations,
            tone: "warning",
          },
          {
            key: "approvals",
            label: t("admin.ops.approvalsTab"),
            count: overview?.pending_approvals,
            degraded: approvalsDegraded,
            tone: "accent",
          },
          { key: "requests", label: t("admin.requests") },
        ],
      },
      {
        id: "live-server",
        label: t("admin.groups.liveServer"),
        items: [
          {
            key: "streams",
            label: t("admin.ops.serverStreamsTab"),
            count: overview?.active_streams,
            degraded: streamsDegraded,
            tone: "neutral",
          },
          {
            key: "downloads",
            label: t("admin.ops.downloadsTab"),
            count: overview?.stuck_downloads,
            degraded: downloadsDegraded,
            tone: "danger",
          },
          { key: "integrations", label: t("admin.integrations") },
        ],
      },
      {
        id: "governance",
        label: t("admin.groups.governance"),
        items: [
          { key: "users", label: t("admin.users") },
          { key: "quotas", label: t("admin.ops.quotasTab") },
          { key: "mutations", label: t("admin.ops.mutationsTab") },
        ],
      },
    ];
    const flatTabs: SectionItem[] = groups.flatMap((group) => group.items);
    const indexByKey = new Map<Tab, number>(flatTabs.map((item, idx) => [item.key, idx]));
    return { sectionGroups: groups, tabs: flatTabs, tabIndexByKey: indexByKey };
  }, [t, overview, approvalsDegraded, streamsDegraded, downloadsDegraded]);
  const activeSectionLabel = tabs.find((item) => item.key === tab)?.label ?? t("admin.escalations");

  const activeGroupLabel =
    sectionGroups.find((group) => group.items.some((item) => item.key === tab))?.label ?? "";
  // Escalations, approvals and stuck downloads waiting outside the open section:
  // the compact mobile picker hides the other sections, so it badges this total.
  const attentionElsewhere = tabs.reduce(
    (sum, item) =>
      item.key !== tab && item.tone && item.tone !== "neutral" ? sum + (item.count ?? 0) : sum,
    0,
  );

  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const moveTabFocus = (targetIndex: number) => {
    tabRefs.current[targetIndex]?.focus();
  };

  const handleTabKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (tabs.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveTabFocus((index + 1) % tabs.length);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveTabFocus((index - 1 + tabs.length) % tabs.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTabFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTabFocus(tabs.length - 1);
    }
  };

  const currentTabError = tabErrors[tab];
  const getSectionBadgeToneClass = (
    selected: boolean,
    tone?: SectionItem["tone"],
  ) =>
    selected
      ? "bg-accent text-accent-on"
      : tone === "danger"
        ? "bg-danger/[0.15] text-danger-text"
        : tone === "warning"
          ? "bg-warning/[0.15] text-warning"
          : tone === "accent"
            ? "bg-accent/[0.15] text-accent-text"
            : "bg-fill-2 text-label-2";

  return (
    <div className="pb-tabbar">
      {isDesktop && (
        <SidebarSlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mx-4 border-t border-sep" />
            <div
              role="tablist"
              aria-orientation="vertical"
              aria-label={t("admin.tabsAria")}
              className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pb-3 pt-3"
            >
              {sectionGroups.map((group) => (
                <div key={group.id}>
                  <p className="mb-1 px-3 text-caption2 font-semibold uppercase tracking-wider text-label-3">
                    {group.label}
                  </p>
                  <div className="space-y-0.5">
                    {group.items.map(({ key, label, count, degraded, tone }) => {
                      const selected = tab === key;
                      const index = tabIndexByKey.get(key) ?? 0;
                      const badgeToneClass = getSectionBadgeToneClass(selected, tone);
                      return (
                        <button
                          key={key}
                          ref={(el) => {
                            tabRefs.current[index] = el;
                          }}
                          id={`admin-tab-${key}`}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          aria-controls={`admin-panel-${key}`}
                          tabIndex={selected ? 0 : -1}
                          onClick={() => selectTab(key)}
                          onKeyDown={handleTabKeyDown(index)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-left text-footnote font-medium transition-colors ${
                            selected
                              ? "border-accent/25 bg-accent/[0.12] text-accent-text"
                              : "border-transparent text-label-2 hover:bg-fill hover:text-label"
                          }`}
                        >
                          <span className="truncate">{label}</span>
                          {degraded ? (
                            <span
                              className="inline-flex shrink-0 items-center text-warning"
                              title={t("admin.unavailable")}
                            >
                              <AlertIcon className="h-3.5 w-3.5" />
                              <span className="sr-only">{t("admin.unavailable")}</span>
                            </span>
                          ) : count != null && count > 0 ? (
                            <span
                              className={`shrink-0 rounded-full px-1.5 py-0.5 text-caption2 font-semibold leading-none tabular-nums ${badgeToneClass}`}
                            >
                              {count}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </SidebarSlot>
      )}

      <PullToRefresh onRefresh={refreshActiveTab} />
      <NavBar
        title={t("admin.title")}
        large
        back={{ label: t("nav.account"), onClick: () => navigate("/account"), desktop: false }}
        trailing={
          <BarButton label={t("requests.refresh")} onClick={() => void handleManualRefresh()}>
            <RefreshIcon className={`h-5 w-5 ${refreshing ? "animate-spin text-accent-text" : ""}`} />
          </BarButton>
        }
      >
        {isDesktop ? (
          <h2 className="mt-1.5 text-title3 font-semibold text-label">{activeSectionLabel}</h2>
        ) : (
          <div className="mt-2 lg:hidden">
            <h2 id={`admin-tab-${tab}`} className="sr-only">
              {activeSectionLabel}
            </h2>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={sectionSheetOpen}
              onClick={() => setSectionSheetOpen(true)}
              className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[14px] border border-control-border bg-surface px-3.5 py-2.5 text-left transition-colors active:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-caption2 font-semibold uppercase tracking-wider text-label-3">
                  {activeGroupLabel}
                </span>
                <span className="block whitespace-normal break-words text-title3 font-semibold leading-snug text-label">
                  {activeSectionLabel}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                {attentionElsewhere > 0 && (
                  <span className="inline-flex min-w-[24px] items-center justify-center rounded-full bg-warning/[0.18] px-2 py-0.5 text-caption2 font-semibold leading-none tabular-nums text-warning">
                    <span aria-hidden="true">{attentionElsewhere}</span>
                    <span className="sr-only">
                      {t("admin.attentionElsewhere", { count: attentionElsewhere })}
                    </span>
                  </span>
                )}
                <ChevronDown className="h-5 w-5 text-label-3 [stroke-width:2.2]" />
              </span>
            </button>
          </div>
        )}

        {degradedKeys.length > 0 && tab !== "integrations" && (
          <div
            role="status"
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-warning/30 bg-warning/[0.11] px-3.5 py-2.5 text-footnote text-warning"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words font-medium leading-snug">
                {t("admin.degradedBannerTitle", { services: degradedNames })}
              </span>
            </div>
            <button
              type="button"
              onClick={() => selectTab("integrations")}
              className="hit-44 shrink-0 rounded-full bg-warning/15 px-2.5 py-1 text-caption font-semibold text-warning transition-colors hover:bg-warning/25"
            >
              {t("admin.degradedBannerAction")}
            </button>
          </div>
        )}
      </NavBar>

      <AdminPanelContainer isDesktop={isDesktop} tab={tab}>
        {tabLoading && !loadedTabs.has(tab) ? (
          tab === "streams" ? (
            <StatusGridSkeleton />
          ) : CARD_TABS.has(tab) ? (
            <AdminCardSkeleton />
          ) : (
            <RowsSkeleton />
          )
        ) : tab !== "streams" && currentTabError && !loadedTabs.has(tab) ? (
          <div role="alert" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
              <AlertIcon className="h-6 w-6" />
            </span>
            <p className="mt-3 text-body font-semibold text-label">{t("admin.loadError")}</p>
            {currentTabError.message !== t("admin.loadError") && (
              <p className="mt-1 text-subhead text-label-2">{currentTabError.message}</p>
            )}
            {currentTabError.diagnostic?.detail && (
              <p className="mt-2 max-w-full break-words rounded-[10px] bg-surface-2 px-3 py-1.5 font-mono text-caption text-label-3">
                {currentTabError.diagnostic.detail}
              </p>
            )}
            <button
              type="button"
              onClick={() => void loadTab(tab, true)}
              className="btn btn-sm btn-gray mt-4"
            >
              {t("common.retry")}
            </button>
          </div>
        ) : (
          <div key={tab} className="animate-fade-in">
            {currentTabError && loadedTabs.has(tab) && (
              <InlineErrorBanner
                message={currentTabError.message}
                onRetry={() => void loadTab(tab, true)}
                retrying={refreshing || tabLoading}
                className="mb-4"
              />
            )}
            {tab === "escalations" && (
              <div className="space-y-4">
                <ScrollFadeStrip scrollClassName="pb-1">
                  {(
                    [
                      { key: "all", label: t("requests.tabs.all"), count: escalations.length },
                      { key: "open", label: t("admin.escalationFilterOpen"), count: openEscalationsCount },
                      {
                        key: "resolved",
                        label: t("admin.escalationFilterResolved"),
                        count: resolvedEscalationsCount,
                      },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      aria-pressed={escalationFilter === f.key}
                      onClick={() => setEscalationFilter(f.key)}
                      className="pill"
                    >
                      <span>{f.label}</span>
                      <span
                        className={`tabular-nums font-normal ${
                          escalationFilter === f.key ? "" : "text-label-3"
                        }`}
                      >
                        {f.count}
                      </span>
                    </button>
                  ))}
                </ScrollFadeStrip>

                {filteredEscalations.length === 0 ? (
                  <EmptyState
                    framed
                    icon={<ChatIcon className="h-7 w-7" />}
                    title={t("admin.noEscalations")}
                    blurb={t("admin.noEscalationsBlurb")}
                  />
                ) : (
                  <div className="space-y-3">
                    {filteredEscalations.map((item) => (
                      <EscalationCard
                        key={item.id}
                        item={item}
                        lang={lang}
                        draftsRef={replyDraftsRef}
                        saving={savingId === item.id}
                        onUpdateStatus={handleUpdateEscalation}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === "approvals" && (
              <div className="space-y-3">
                {!approvalsConfigured ? (
                  <EmptyState
                    framed
                    tone="amber"
                    icon={<AlertIcon className="h-7 w-7" />}
                    title={t("admin.ops.pulsarrNotConfigured")}
                    blurb={t("admin.ops.pulsarrNotConfiguredBlurb")}
                  />
                ) : approvals.length === 0 ? (
                  <EmptyState
                    framed
                    icon={<CheckIcon className="h-7 w-7" />}
                    title={t("admin.ops.noApprovals")}
                    blurb={t("admin.ops.noApprovalsBlurb")}
                  />
                ) : (
                  approvals.map((item) => (
                    <ApprovalCard
                      key={item.id}
                      item={item}
                      lang={lang}
                      busy={decidingApprovalId === item.id}
                      onApprove={handleApproveItem}
                      onRequestReject={handleRequestRejectApproval}
                    />
                  ))
                )}
              </div>
            )}

            {tab === "downloads" && (
              <div className="space-y-3">
                {downloadsDegradedServices && downloads?.available !== false && (
                  <div
                    role="alert"
                    className="flex items-start gap-3 rounded-[14px] border border-warning/25 bg-warning/[0.1] px-4 py-3 text-footnote text-label"
                  >
                    <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                    <p className="min-w-0 flex-1">
                      {t("status.downloadsPartialWarning", { services: downloadsDegradedServices })}
                    </p>
                  </div>
                )}
                {downloads?.maintenance ? (
                  <div
                    role="status"
                    className="flex items-start gap-3 rounded-card border border-warning/25 bg-warning/[0.08] px-4 py-4 text-subhead text-label"
                  >
                    <InfoIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                    <p className="min-w-0 flex-1">{t("status.downloadsMaintenance")}</p>
                  </div>
                ) : downloads && !downloads.available ? (
                  <div
                    role="alert"
                    className="flex items-start gap-3 rounded-card border border-warning/25 bg-warning/[0.1] px-4 py-4 text-subhead text-label"
                  >
                    <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                    <p className="min-w-0 flex-1">
                      {downloadsDegradedServices
                        ? t("status.downloadsUnavailableServices", { services: downloadsDegradedServices })
                        : t("status.downloadsUnavailable")}
                    </p>
                  </div>
                ) : !downloads || downloads.downloads.length === 0 ? (
                  <EmptyState
                    framed
                    icon={<DownloadIcon className="h-7 w-7" />}
                    title={t("status.noDownloads")}
                    blurb={t("admin.ops.noDownloadsBlurb")}
                  />
                ) : (
                  downloads.downloads.map((item) => {
                    const cleanTitle = getCleanMediaTitle(item);
                    const baseKey = getDownloadItemKey(item);
                    const blocklisting = isDownloadActionBusy(item, "blocklist_and_research");
                    const resuming = isDownloadActionBusy(item, "resume_torrent");
                    const itemBusy = isDownloadItemBusy(item);
                    const { pct, metadataLine, badgeClass, badgeLabel, isImporting } = getAdminDownloadDisplay(
                      item,
                      lang,
                      t,
                    );
                    const hasDownloadActions =
                      canBlocklistDownload(item) || canResumeDownload(item);
                    return (
                      <article
                        key={baseKey}
                        className={`rounded-card bg-surface p-4 sm:p-5 ${
                          item.stuck ? "ring-1 ring-inset ring-warning/25" : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <h2 className="min-w-0 whitespace-normal break-words text-body font-semibold text-label">
                              {cleanTitle}
                            </h2>
                            <p className="mt-0.5 min-w-0 whitespace-normal break-words text-footnote text-label-2">
                              {metadataLine}
                            </p>
                          </div>
                          <span className={`tag shrink-0 ${badgeClass}`}>
                            {badgeLabel}
                          </span>
                        </div>

                        <progress
                          className={`hub-progress mt-3 ${
                            item.stuck ? "hub-progress-warn" : isImporting ? "hub-progress-info" : ""
                          }`}
                          value={pct}
                          max={100}
                          aria-label={t("chat.widgets.progressLabel", { title: cleanTitle })}
                        />

                        {(item.stuck || item.stuck_reason || item.stuck_message || item.stuck_detail) && (() => {
                          const stuckCopy =
                            item.stuck || item.stuck_reason || item.stuck_message
                              ? getStuckCopy(item.stuck_reason, item.stuck_message)
                              : null;
                          return (
                            <div className="mt-2.5 rounded-[10px] bg-surface-2 px-3 py-2 text-footnote text-label-2">
                              {stuckCopy && (
                                <>
                                  <p className="font-semibold text-label">{stuckCopy.title}</p>
                                  <p className="mt-0.5 text-label-2">{stuckCopy.blurb}</p>
                                </>
                              )}
                              {item.stuck_detail && (
                                <p className={`${stuckCopy ? "mt-1.5" : ""} break-words font-mono text-caption text-label-3`}>
                                  {item.stuck_detail}
                                </p>
                              )}
                            </div>
                          );
                        })()}

                        {hasDownloadActions && (
                          <div className="mt-3 flex flex-col gap-2 border-t border-sep pt-3 sm:flex-row sm:flex-wrap">
                            {canBlocklistDownload(item) && (
                              <button
                                type="button"
                                disabled={itemBusy}
                                onClick={() => {
                                  setConfirmError(null);
                                  setPendingConfirm({ kind: "blocklist_download", item, cleanTitle });
                                }}
                                aria-label={`${t("admin.ops.blocklistAndResearch")} — ${cleanTitle}`}
                                className="btn btn-sm btn-destructive w-full justify-center gap-1.5 sm:w-auto"
                              >
                                {blocklisting && <Spinner className="h-3.5 w-3.5" />}
                                <span>{t("admin.ops.blocklistAndResearch")}</span>
                              </button>
                            )}
                            {canResumeDownload(item) && (
                              <button
                                type="button"
                                disabled={itemBusy}
                                onClick={() => void handleDownloadAction(item, "resume_torrent")}
                                aria-label={`${t("admin.ops.resumeTorrent")} — ${cleanTitle}`}
                                className="btn btn-sm btn-tinted w-full justify-center gap-1.5 sm:w-auto"
                              >
                                {resuming && <Spinner className="h-3.5 w-3.5" />}
                                <span>{t("admin.ops.resumeTorrent")}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {tab === "streams" && (() => {
              const serverLoad = sessionsData?.server_load ?? null;
              const streamsUnreachable = Boolean(tabErrors.streams) && !sessionsData;
              const telemetryState = sessionsData?.maintenance
                ? "maintenance"
                : resolveTelemetryState(serverLoad, streamsUnreachable);
              const isMaintenance = telemetryState === "maintenance";
              const heroIsAlert =
                !isMaintenance &&
                (telemetryState === "unreachable" ||
                  telemetryState === "error" ||
                  telemetryState === "offline");
              const isDegraded = !isMaintenance && telemetryState === "degraded";
              const isUnconfigured = !isMaintenance && telemetryState === "unconfigured";
              const tone = isMaintenance
                ? "amber"
                : heroIsAlert
                  ? "red"
                  : isUnconfigured
                    ? "gray"
                    : isDegraded
                      ? "amber"
                      : "green";
              const toneTile = {
                red: "tile-red",
                amber: "tile-amber",
                green: "tile-green",
                gray: "tile-gray",
              }[tone];
              const loadLabel =
                serverLoad?.load === "heavy"
                  ? t("status.loadHeavy")
                  : serverLoad?.load === "moderate"
                    ? t("status.loadModerate")
                    : t("status.loadLight");
              const loadTone =
                serverLoad?.load === "heavy"
                  ? "text-danger"
                  : serverLoad?.load === "moderate"
                    ? "text-warning"
                    : "text-positive";
              const heroPillLabel =
                telemetryState === "unreachable"
                  ? t("status.pillUnreachable")
                  : isMaintenance
                    ? t("status.pillMaintenance")
                    : telemetryState === "unconfigured"
                      ? t("status.telemetryUnconfiguredPill")
                      : telemetryState === "error"
                        ? t("status.telemetryErrorPill")
                        : telemetryState === "offline"
                          ? t("status.pillOffline")
                          : isDegraded
                            ? t("status.pillBusy")
                            : t("status.pillOnline");
              const heroTitle =
                telemetryState === "unreachable"
                  ? t("status.hubUnreachable")
                  : isMaintenance
                    ? t("status.serverMaintenance")
                    : telemetryState === "unconfigured"
                      ? t("status.telemetryUnconfiguredTitle")
                      : telemetryState === "error"
                        ? t("status.telemetryErrorTitle")
                        : telemetryState === "offline"
                          ? t("status.serverUnavailable")
                          : isDegraded
                            ? t("status.serverDegraded")
                            : t("status.serverOperational");
              const heroSubtext =
                telemetryState === "unreachable"
                  ? t("status.hubUnreachableSub")
                  : isMaintenance
                    ? t("status.maintenanceSub")
                    : telemetryState === "unconfigured"
                      ? t("status.telemetryUnconfiguredSub")
                      : telemetryState === "error"
                        ? t("status.telemetryErrorSub")
                        : telemetryState === "offline"
                          ? t("status.unavailable")
                          : isDegraded
                            ? `${loadLabel} · ${t("status.transcodesCount", { count: serverLoad?.transcode_count ?? 0 })}`
                            : t("status.serverOperationalSub");
              const disks = overview?.disks ?? serverLoad?.disks ?? [];
              const arrHealth = overview?.arr_health ?? serverLoad?.arr_health ?? { radarr: [], sonarr: [] };
              const arrWarnings = [
                ...arrHealth.radarr.map((w) => ({ service: "Radarr", ...w })),
                ...arrHealth.sonarr.map((w) => ({ service: "Sonarr", ...w })),
              ];
              const serviceEntries = Object.entries(overview?.services ?? {});
              const arrServices = (["radarr", "sonarr"] as const).map((key) => ({
                key,
                name: formatIntegrationName(key),
                state: resolveArrServiceState(arrHealth, key, overview?.services),
                warningCount: arrHealth[key]?.length ?? 0,
                errorDetail: arrHealth.degraded?.[key],
              }));
              const arrErrors = arrServices.filter((s) => s.state === "error");
              const allArrUnconfigured = arrServices.every((s) => s.state === "unconfigured");

              return (
                <div className="space-y-4">
                  {/* Server Health Summary */}
                  <div
                    role={heroIsAlert ? "alert" : "status"}
                    className="rounded-card bg-surface p-4 sm:p-5"
                  >
                    <div className="flex items-center gap-4">
                      <span className={`icon-tile h-12 w-12 rounded-[14px] ${toneTile}`}>
                        {isUnconfigured ? (
                          <InfoIcon className="h-6 w-6 [stroke-width:2]" />
                        ) : heroIsAlert || isDegraded || isMaintenance ? (
                          <AlertIcon className="h-6 w-6 [stroke-width:2]" />
                        ) : (
                          <CheckIcon className="h-6 w-6 [stroke-width:2.6]" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-footnote font-semibold ${
                            tone === "red"
                              ? "text-danger"
                              : tone === "amber"
                                ? "text-warning"
                                : tone === "gray"
                                  ? "text-label-2"
                                  : "text-positive"
                          }`}
                        >
                          {heroPillLabel}
                        </p>
                        <h2 className="text-title3 font-semibold text-label">{heroTitle}</h2>
                      </div>
                    </div>

                    <p className="mt-3 text-subhead text-label-2">{heroSubtext}</p>

                    {telemetryState === "unreachable" && (
                      <div className="mt-4">
                        <button
                          type="button"
                          disabled={refreshing || tabLoading}
                          onClick={() => void loadTab("streams", true)}
                          className="btn btn-sm btn-gray"
                        >
                          {t("common.retry")}
                        </button>
                      </div>
                    )}

                    {serviceEntries.length > 0 && (
                      <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3.5">
                        {serviceEntries.map(([name, state]) => {
                          const displayName = formatIntegrationName(name);
                          const statusKey = !state.configured
                            ? "unconfigured"
                            : state.maintenance
                              ? "maintenance"
                              : state.reachable
                                ? "reachable"
                                : "unreachable";
                          const statusText = t(`status.integrationState.${statusKey}`);
                          return (
                            <span
                              key={name}
                              title={`${displayName} — ${statusText}`}
                              className={`tag h-7 gap-1.5 px-2.5 ${
                                !state.configured
                                  ? "tag-gray"
                                  : state.maintenance
                                    ? "tag-amber"
                                    : state.reachable
                                      ? "tag-green"
                                      : "tag-red"
                              }`}
                            >
                              {!state.configured || state.maintenance ? (
                                <span
                                  aria-hidden="true"
                                  className={`h-2 w-2 shrink-0 rounded-full bg-current ${
                                    state.configured ? "" : "opacity-60"
                                  }`}
                                />
                              ) : state.reachable ? (
                                <CheckIcon className="h-3.5 w-3.5 shrink-0 [stroke-width:2.5]" />
                              ) : (
                                <AlertIcon className="h-3.5 w-3.5 shrink-0 [stroke-width:2.2]" />
                              )}
                              <span>{displayName}</span>
                              <span className="sr-only"> — {statusText}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Live Load Metrics */}
                  {serverLoad && serverLoad.available !== false && (
                    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                      <ServerStatCard
                        label={t("status.streams")}
                        value={String(serverLoad.stream_count)}
                        subtext={
                          serverLoad.direct_play_count > 0
                            ? t("status.directPlayCount", { count: serverLoad.direct_play_count })
                            : undefined
                        }
                      />
                      <ServerStatCard
                        label={t("status.transcodes")}
                        value={String(serverLoad.transcode_count)}
                        tone={serverLoad.transcode_count > 2 ? "text-warning" : undefined}
                        subtext={
                          serverLoad.transcode_count > 0
                            ? t("status.activeTranscoding")
                            : t("status.gpuIdle")
                        }
                      />
                      <ServerStatCard
                        label={t("status.bandwidth")}
                        value={`${serverLoad.total_bandwidth_mbps}`}
                        unit="Mbps"
                        subtext={t("status.throughput")}
                      />
                      <ServerStatCard
                        label={t("status.load")}
                        value={loadLabel}
                        tone={loadTone}
                        subtext={
                          serverLoad.buffering_count > 0
                            ? `${serverLoad.buffering_count} ${t("status.buffering")}`
                            : t("status.normalOps")
                        }
                      />
                    </div>
                  )}

                  {/* Storage & Arr Health */}
                  {disks.length > 0 && (
                    <div className="rounded-card bg-surface p-4 sm:p-5">
                      <p className="text-subhead font-semibold text-label">{t("status.disksTitle")}</p>
                      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {disks.map((disk) => {
                          const pct =
                            disk.total_gb > 0
                              ? Math.min(100, Math.max(0, Math.round((disk.used_gb / disk.total_gb) * 100)))
                              : 0;
                          return (
                            <div key={disk.path} className="space-y-1.5 rounded-[14px] bg-surface-2 p-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="min-w-0 break-words font-mono text-subhead font-semibold text-label">
                                  {disk.path}
                                </span>
                                <span className={`tag tag-wrap ${disk.low ? "tag-red" : "tag-gray"} tabular-nums`}>
                                  {t("status.diskFree", { free: disk.free_gb, total: disk.total_gb })}
                                </span>
                              </div>
                              <progress
                                className={`hub-progress ${
                                  disk.low
                                    ? "hub-progress-danger"
                                    : pct >= 85
                                      ? "hub-progress-warn"
                                      : "hub-progress-ok"
                                }`}
                                value={pct}
                                max={100}
                                aria-label={t("status.diskUsageAria", { path: disk.path, pct })}
                              />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {(overview || serverLoad) && (
                    <div className="rounded-card bg-surface p-4 sm:p-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-subhead font-semibold text-label">{t("status.arrHealthTitle")}</p>
                        <div className="flex flex-wrap items-center gap-2">
                          {arrServices.map(({ key, name, state, warningCount }) => {
                            const stateLabel =
                              state === "warnings"
                                ? t("status.arrServiceState.warnings", { count: warningCount })
                                : t(`status.arrServiceState.${state}`);
                            const tagTone =
                              state === "healthy"
                                ? "tag-green"
                                : state === "warnings" || state === "maintenance"
                                  ? "tag-amber"
                                  : state === "error"
                                    ? "tag-red"
                                    : "tag-gray";
                            return (
                              <span key={key} className={`tag tag-wrap ${tagTone}`}>
                                {state === "healthy" ? (
                                  <CheckIcon className="h-3.5 w-3.5 shrink-0 [stroke-width:2.5]" />
                                ) : state === "warnings" || state === "maintenance" || state === "error" ? (
                                  <AlertIcon className="h-3.5 w-3.5 shrink-0 [stroke-width:2.2]" />
                                ) : null}
                                <span>{t("status.arrServiceBadge", { service: name, state: stateLabel })}</span>
                              </span>
                            );
                          })}
                        </div>
                      </div>
                      {allArrUnconfigured && arrErrors.length === 0 && arrWarnings.length === 0 && (
                        <p className="mt-2.5 text-footnote text-label-2">
                          {t("status.arrHealthUnconfiguredSub")}
                        </p>
                      )}
                      {arrErrors.length > 0 && (
                        <ul className="mt-3 space-y-2">
                          {arrErrors.map((err) => (
                            <li
                              key={`${err.key}-error`}
                              className="flex items-start gap-2.5 rounded-[12px] bg-danger/[0.1] px-3.5 py-2.5 text-footnote"
                            >
                              <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                              <div className="min-w-0 flex-1">
                                <span className="font-semibold text-label">{err.name}</span>
                                <p className="mt-0.5 text-label-2">
                                  {err.errorDetail || t("status.arrHealthErrorFallback")}
                                </p>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                      {arrWarnings.length > 0 && (
                        <ul className="mt-3 space-y-2">
                          {arrWarnings.map((w, idx) => (
                            <li
                              key={`${w.service}-${idx}`}
                              className="flex items-start gap-2.5 rounded-[12px] bg-warning/[0.1] px-3.5 py-2.5 text-footnote"
                            >
                              <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                              <div className="min-w-0 flex-1">
                                <span className="font-semibold text-label">{w.service}</span>
                                {w.source && <span className="text-label-3"> · {w.source}</span>}
                                <p className="mt-0.5 text-label-2">{w.message}</p>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {/* Active Streams */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <h2 className="section-title pb-0">{t("status.allStreamsTitle")}</h2>
                        {(sessionsData?.sessions.length ?? 0) > 0 && (
                          <span className="tag tag-orange shrink-0 tabular-nums">
                            {sessionsData?.sessions.length}
                          </span>
                        )}
                      </div>
                      <Link to="/guides/playback-quality" className="btn btn-plain text-subhead">
                        {t("status.qualityGuide")}
                      </Link>
                    </div>

                    {sessionsData?.maintenance ? (
                      <EmptyState
                        framed
                        tone="amber"
                        icon={<InfoIcon className="h-7 w-7" />}
                        title={t("admin.ops.streamsMaintenanceTitle")}
                        blurb={t("admin.ops.streamsMaintenanceBlurb")}
                      />
                    ) : !sessionsData?.available ? (
                      <EmptyState
                        framed
                        tone="amber"
                        icon={<AlertIcon className="h-7 w-7" />}
                        title={t("status.unavailable")}
                        blurb={t("admin.ops.streamsUnavailableBlurb")}
                      />
                    ) : sessionsData.sessions.length === 0 ? (
                      <EmptyState
                        framed
                        icon={<PlayIcon className="h-7 w-7" />}
                        title={t("status.noActiveStreams")}
                        blurb={t("admin.ops.noActiveStreamsBlurb")}
                      />
                    ) : (
                      sessionsData.sessions.map((session) => {
                        const isDirect = !session.diagnosis.is_transcoding;
                        const mbps = session.bandwidth_kbps
                          ? `${(session.bandwidth_kbps / 1000).toFixed(1)} Mbps`
                          : null;
                        return (
                          <article
                            key={session.session_key}
                            className={`rounded-card bg-surface p-4 sm:p-5 ${
                              isDirect ? "" : "ring-1 ring-inset ring-warning/25"
                            }`}
                          >
                            <div className="flex items-start gap-3">
                              <span
                                className={`icon-tile h-10 w-10 rounded-[11px] ${
                                  isDirect ? "tile-green" : "tile-amber"
                                }`}
                              >
                                <PlayIcon className="h-5 w-5 fill-current [stroke-width:1.5]" />
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="tag tag-gray min-w-0 max-w-full font-semibold text-label">
                                    <span className="min-w-0 break-words">
                                      {session.user || t("chat.widgets.unknownUser")}
                                    </span>
                                  </span>
                                  <p className="min-w-0 max-w-full whitespace-normal break-words text-body font-semibold text-label">
                                    {session.title || "Plex"}
                                  </p>
                                </div>
                                <p className="mt-0.5 min-w-0 whitespace-normal break-words text-subhead text-label-2">
                                  {[session.player, session.product, session.location?.toUpperCase(), mbps]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </p>
                                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                  <span className={`tag ${isDirect ? "tag-green" : "tag-amber"}`}>
                                    {isDirect ? (
                                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.6]" />
                                    ) : (
                                      <FlameIcon className="h-3.5 w-3.5" />
                                    )}
                                    {isDirect ? t("status.directPlay") : t("status.transcoding")}
                                  </span>
                                  {session.source_resolution && (
                                    <span className="tag tag-gray font-mono">
                                      {session.source_resolution}
                                      {session.stream_resolution &&
                                      session.stream_resolution !== session.source_resolution
                                        ? ` → ${session.stream_resolution}`
                                        : ""}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                            <progress
                              className={`hub-progress mt-3 ${
                                isDirect ? "hub-progress-ok" : "hub-progress-warn"
                              }`}
                              value={Math.max(0, Math.min(100, session.progress_percent))}
                              max={100}
                              aria-label={t("status.watchedPercent", { percent: session.progress_percent })}
                            />
                            <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3.5">
                              <button
                                type="button"
                                onClick={() =>
                                  navigate("/", {
                                    state: {
                                      attachedStream: session,
                                      prompt: isDirect
                                        ? t("status.askAboutAdminStreamPrompt", {
                                            user: session.user || t("chat.widgets.unknownUser"),
                                            title: session.title || "Plex",
                                          })
                                        : t("status.askAboutAdminTranscodePrompt", {
                                            user: session.user || t("chat.widgets.unknownUser"),
                                            title: session.title || "Plex",
                                          }),
                                    },
                                  })
                                }
                                className="btn btn-sm btn-gray btn-wrap gap-1.5"
                              >
                                <ChatIcon className="h-4 w-4 shrink-0" />
                                <span>{t("status.askAboutIt")}</span>
                              </button>
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })()}

            {tab === "quotas" && (
              <div className="space-y-3">
                {quotasConfigured && Object.keys(quotasDegraded).length > 0 && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-warning/30 bg-warning/[0.11] px-3.5 py-2.5 text-footnote text-warning"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <AlertIcon className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 break-words font-medium">
                        {t("admin.quotasDegradedBanner")}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void loadTab("quotas", true)}
                        className="hit-44 rounded-full bg-warning/15 px-2.5 py-1 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/25 active:scale-[0.98]"
                      >
                        {t("common.retry")}
                      </button>
                      <button
                        type="button"
                        onClick={() => selectTab("integrations")}
                        className="hit-44 rounded-full bg-warning/15 px-2.5 py-1 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/25 active:scale-[0.98]"
                      >
                        {t("admin.degradedBannerAction")}
                      </button>
                    </div>
                  </div>
                )}
                {!quotasConfigured ? (
                  <EmptyState
                    framed
                    tone="amber"
                    icon={<AlertIcon className="h-7 w-7" />}
                    title={t("admin.ops.pulsarrNotConfigured")}
                    blurb={t("admin.ops.pulsarrNotConfiguredBlurb")}
                  />
                ) : quotasMaintenance ? (
                  <EmptyState
                    framed
                    tone="amber"
                    icon={<InfoIcon className="h-7 w-7" />}
                    title={t("admin.ops.quotasMaintenanceTitle")}
                    blurb={t("admin.ops.quotasMaintenanceBlurb")}
                  />
                ) : quotas.length === 0 ? (
                  <EmptyState
                    framed
                    icon={<SlidersIcon className="h-7 w-7" />}
                    title={t("admin.ops.noQuotas")}
                    blurb={t("admin.ops.noQuotasBlurb")}
                  />
                ) : (
                  quotas.map((qUser) => {
                    const movieMeter = qUser.quota?.movie ?? extractFallbackMeter(qUser.quota, "movie");
                    const showMeter = qUser.quota?.show ?? extractFallbackMeter(qUser.quota, "show");
                    const heldTotal =
                      (qUser.pending_held?.movie ?? 0) + (qUser.pending_held?.show ?? 0);
                    return (
                      <article key={qUser.user_id} className="rounded-card bg-surface p-4 sm:p-5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <h2 className="min-w-0 max-w-full whitespace-normal break-words text-body font-semibold text-label">
                              {qUser.username}
                            </h2>
                            {qUser.role === "admin" && (
                              <span className="tag tag-orange">{t("account.owner")}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {!qUser.can_request && (
                              <span className="tag tag-red">{t("admin.ops.requestsDisabledTag")}</span>
                            )}
                            {heldTotal > 0 && (
                              <span className="tag tag-amber">
                                {t("chat.widgets.pendingHeld", { count: heldTotal })}
                              </span>
                            )}
                          </div>
                        </div>

                        {!qUser.pulsarr_user_id ? (
                          <p className="mt-2 text-footnote text-label-3">
                            {t("admin.ops.unlinkedPulsarr")}
                          </p>
                        ) : (
                          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <QuotaMeterRow
                              label={t("chat.widgets.moviesQuota")}
                              meter={movieMeter}
                              variant="card"
                            />
                            <QuotaMeterRow
                              label={t("chat.widgets.showsQuota")}
                              meter={showMeter}
                              variant="card"
                            />
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {tab === "mutations" && (
              <div className="space-y-3">
                {mutations.length === 0 ? (
                  <EmptyState
                    framed
                    icon={<HistoryIcon className="h-7 w-7" />}
                    title={t("admin.ops.noMutations")}
                    blurb={t("admin.ops.noMutationsBlurb")}
                  />
                ) : (
                  mutations.map((item) => {
                    const isTiming = item.kind === "subtitle_timing";
                    const canRevert = isTiming && !item.reverted_at;
                    const detail = (item.detail && typeof item.detail === "object"
                      ? item.detail
                      : {}) as Record<string, unknown>;
                    const offsetMs =
                      typeof detail.offset_ms === "number"
                        ? detail.offset_ms
                        : typeof detail.amount_ms === "number"
                          ? detail.amount_ms
                          : null;
                    const mutationTitle = formatMutationTitle(item, t);
                    return (
                      <article key={item.id} className="rounded-card bg-surface p-4 sm:p-5">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <h2 className="text-body font-semibold text-label">{mutationTitle}</h2>
                            <p className="mt-0.5 text-footnote text-label-2">
                              {item.username} · {formatDateTime(item.created_at, lang)}
                            </p>
                          </div>
                          <span
                            className={`tag ${
                              item.reverted_at
                                ? "tag-gray"
                                : isTiming
                                  ? "tag-orange"
                                  : "tag-blue"
                            }`}
                          >
                            {t(`admin.ops.mutationKind.${item.kind}`, { defaultValue: item.kind })}
                          </span>
                        </div>

                        {offsetMs != null && (
                          <p className="mt-2 font-mono text-footnote text-label-2">
                            {t("admin.ops.timingOffset", {
                              offset: offsetMs > 0 ? `+${offsetMs}` : `${offsetMs}`,
                            })}
                          </p>
                        )}

                        {item.reverted_at ? (
                          <p className="mt-2 text-footnote text-label-3">
                            {t("admin.ops.revertedMeta", {
                              user: item.reverted_by_username || t("account.owner"),
                              date: formatDateTime(item.reverted_at, lang),
                            })}
                          </p>
                        ) : (
                          canRevert && (
                            <div className="mt-3 border-t border-sep pt-3">
                              <button
                                type="button"
                                disabled={revertingId === item.id}
                                onClick={() => {
                                  setConfirmError(null);
                                  setPendingConfirm({ kind: "revert_mutation", item });
                                }}
                                aria-label={`${t("admin.ops.revertTiming")} — ${mutationTitle}`}
                                className="btn btn-sm btn-tinted gap-1.5"
                              >
                                {revertingId === item.id && <Spinner className="h-3.5 w-3.5" />}
                                <span>{t("admin.ops.revertTiming")}</span>
                              </button>
                            </div>
                          )
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {tab === "requests" &&
              (requests.length === 0 ? (
                <EmptyState
                  framed
                  icon={<BookmarkIcon className="h-7 w-7" />}
                  title={t("admin.noRequests")}
                  blurb={t("admin.noRequestsBlurb")}
                />
              ) : (
                <ul className="group-list">
                  {requests.map((item) => (
                    <li
                      key={item.id}
                      className="row flex-col items-start gap-2 py-3 sm:flex-row sm:items-center sm:gap-3 sm:py-2.5"
                    >
                      <div className="w-full min-w-0 flex-1 sm:w-auto">
                        <p className="min-w-0 whitespace-normal break-words text-body text-label">
                          {item.title}
                        </p>
                        <p className="min-w-0 whitespace-normal break-words text-footnote text-label-2">
                          {item.user} · {formatDateTime(item.created_at, lang)}
                        </p>
                      </div>
                      <span
                        className={`tag shrink-0 ${
                          item.result === "submitted" || item.result === "completed"
                            ? "tag-green"
                            : item.result === "cancelled"
                              ? "tag-gray"
                              : "tag-red"
                        }`}
                      >
                        {t(`admin.requestResult.${item.result}`, { defaultValue: item.result })}
                      </span>
                    </li>
                  ))}
                </ul>
              ))}

            {tab === "users" && (
              <div className="space-y-4">
                <UserInviteForm
                  libraries={libraries}
                  selectedLibs={selectedLibs}
                  librariesError={librariesError}
                  retryingLibraries={retryingLibraries}
                  emailConfigured={emailConfigured}
                  lang={lang}
                  onToggleLibrary={toggleLibrary}
                  onRetryLibraries={handleRetryLibraries}
                />

                <ul className="group-list">
                  {users.map((item) => (
                    <UserRow
                      key={item.id}
                      item={item}
                      lang={lang}
                      updating={updatingUserId === item.id}
                      onToggleCanRequest={handleToggleCanRequest}
                    />
                  ))}
                </ul>
              </div>
            )}

            {tab === "integrations" && (() => {
              const entries = Object.entries(integrations);
              const configuredEntries = entries.filter(([, s]) => s.configured);
              const pausedCount = configuredEntries.filter(([, s]) => Boolean(s.maintenance)).length;
              const activeConfiguredCount = configuredEntries.length - pausedCount;
              const onlineCount = configuredEntries.filter(
                ([, s]) => !s.maintenance && s.reachable,
              ).length;

              return (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                    <p className="text-footnote text-label-2 tabular-nums">
                      {pausedCount > 0
                        ? t("admin.integrationDiag.summaryOnlineWithPaused", {
                            online: onlineCount,
                            configured: activeConfiguredCount,
                            paused: pausedCount,
                          })
                        : t("admin.integrationDiag.summaryOnline", {
                            online: onlineCount,
                            configured: activeConfiguredCount,
                          })}
                    </p>
                    <button
                      type="button"
                      disabled={forceRefreshingIntegrations}
                      onClick={() => void handleForceRefreshIntegrations()}
                      className="btn btn-sm btn-gray inline-flex min-h-[40px] items-center gap-2"
                    >
                      <RefreshIcon
                        className={`h-4 w-4 ${forceRefreshingIntegrations ? "animate-spin text-accent-text" : ""}`}
                      />
                      <span>
                        {forceRefreshingIntegrations
                          ? t("admin.integrationDiag.refreshingAll")
                          : t("admin.integrationDiag.forceRefresh")}
                      </span>
                    </button>
                  </div>

                  <ul className="group-list">
                    {entries.map(([name, state]) => {
                      const displayName = formatIntegrationName(name);
                      const inMaintenance = state.configured && Boolean(state.maintenance);
                      const breaker = state.circuit_breaker;
                      const breakerTripped = Boolean(breaker && breaker.state !== "closed");
                      const isTesting = testingService === name;
                      const isToggling = togglingMaintenance === name;
                      const isResetting = resettingBreaker === name;
                      const dotClass = !state.configured
                        ? "bg-label-3"
                        : inMaintenance
                          ? "bg-warning"
                          : state.reachable
                            ? "bg-positive"
                            : "bg-danger";

                      return (
                        <li
                          key={name}
                          className={
                            state.configured
                              ? "flex flex-col gap-3 px-4 py-3.5"
                              : "flex flex-col gap-1.5 px-4 py-3.5"
                          }
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                              <p className="truncate text-body font-medium text-label">
                                {displayName}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`tag ${state.configured ? "tag-gray" : "tag-amber"}`}>
                                {state.configured ? t("admin.configured") : t("admin.notConfigured")}
                              </span>

                              {inMaintenance ? (
                                <span className="tag tag-amber">
                                  {t("admin.integrationDiag.maintenanceActive")}
                                </span>
                              ) : state.configured ? (
                                <span className={`tag ${state.reachable ? "tag-green" : "tag-red"}`}>
                                  {state.reachable ? (
                                    <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.6]" />
                                  ) : (
                                    <XIcon className="h-3.5 w-3.5 [stroke-width:2.6]" />
                                  )}
                                  {state.reachable ? t("admin.reachable") : t("admin.unreachable")}
                                </span>
                              ) : null}

                              {state.latency_ms != null && state.configured && !inMaintenance && (
                                <span className="tag tag-gray tabular-nums">
                                  {t("admin.integrationDiag.latency", { ms: state.latency_ms })}
                                </span>
                              )}

                              {state.status_code != null && state.configured && !state.reachable && !inMaintenance && (
                                <span className="tag tag-red tabular-nums">
                                  {t("admin.integrationDiag.httpStatus", { code: state.status_code })}
                                </span>
                              )}

                              {state.configured && breaker && breaker.state !== "closed" && (
                                <span
                                  className={`tag tabular-nums ${
                                    breaker.state === "open" ? "tag-red" : "tag-amber"
                                  }`}
                                >
                                  {breaker.state === "half_open"
                                    ? t("admin.integrationDiag.breakerHalfOpen", {
                                        failures: breaker.failures,
                                        threshold: breaker.threshold,
                                      })
                                    : breaker.retry_after_seconds > 0
                                      ? t("admin.integrationDiag.breakerOpenRetry", {
                                          failures: breaker.failures,
                                          threshold: breaker.threshold,
                                          seconds: breaker.retry_after_seconds,
                                        })
                                      : t("admin.integrationDiag.breakerOpen", {
                                          failures: breaker.failures,
                                          threshold: breaker.threshold,
                                        })}
                                </span>
                              )}
                            </div>
                          </div>

                          {state.configured ? (
                            <>
                              {(inMaintenance || state.error_code || state.error) && (() => {
                                const probeErr = resolveProbeError(state, t);
                                return (
                                  <div
                                    className={`rounded-[10px] border px-3 py-2 text-footnote break-words ${
                                      inMaintenance
                                        ? "border-warning/25 bg-warning/[0.09] text-warning"
                                        : "border-danger/25 bg-danger/[0.09] text-danger-text"
                                    }`}
                                  >
                                    <p>{probeErr.message}</p>
                                    {probeErr.diagnostic?.detail && (
                                      <p className="mt-1 break-words font-mono text-caption text-label-2">
                                        {probeErr.diagnostic.detail}
                                      </p>
                                    )}
                                  </div>
                                );
                              })()}

                              <div className="flex flex-wrap items-center justify-between gap-3">
                                <span className="text-caption text-label-3 tabular-nums">
                                  {t("admin.integrationDiag.lastChecked")}:{" "}
                                  {formatDateTime(state.checked_at, lang)}
                                </span>

                                <div className="flex flex-wrap items-center gap-3">
                                  {breakerTripped && (
                                    <button
                                      type="button"
                                      disabled={isResetting || isTesting || isToggling}
                                      onClick={() => void handleResetBreaker(name)}
                                      className="btn btn-sm btn-tinted inline-flex min-h-[38px] items-center gap-1.5"
                                    >
                                      {isResetting ? (
                                        <Spinner className="h-3.5 w-3.5" />
                                      ) : (
                                        <RefreshIcon className="h-3.5 w-3.5" />
                                      )}
                                      <span>
                                        {isResetting
                                          ? t("admin.integrationDiag.resettingBreaker")
                                          : t("admin.integrationDiag.resetBreaker")}
                                      </span>
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    disabled={
                                      inMaintenance ||
                                      isTesting ||
                                      isToggling ||
                                      isResetting
                                    }
                                    onClick={() => void handleTestIntegration(name)}
                                    className="btn btn-sm btn-gray inline-flex min-h-[38px] items-center gap-1.5"
                                  >
                                    {isTesting ? (
                                      <Spinner className="h-3.5 w-3.5" />
                                    ) : (
                                      <RefreshIcon className="h-3.5 w-3.5" />
                                    )}
                                    <span>
                                      {isTesting
                                        ? t("admin.integrationDiag.testing")
                                        : t("admin.integrationDiag.testNow")}
                                    </span>
                                  </button>

                                  <div className="flex items-center gap-2">
                                    <span className="text-footnote text-label-2">
                                      {t("admin.integrationDiag.maintenance")}
                                    </span>
                                    <Switch
                                      checked={inMaintenance}
                                      disabled={isToggling || isTesting || isResetting}
                                      onChange={(next) => void handleToggleMaintenance(name, next)}
                                      label={`${t("admin.integrationDiag.maintenance")} — ${displayName}`}
                                    />
                                  </div>
                                </div>
                              </div>
                            </>
                          ) : (
                            <p className="pl-5 text-caption text-label-3">
                              {t("admin.integrationDiag.configuredViaEnv")}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })()}
          </div>
        )}
      </AdminPanelContainer>

      <Sheet
        open={sectionSheetOpen}
        onClose={() => setSectionSheetOpen(false)}
        title={t("admin.tabsAria")}
      >
        <div className="space-y-4 pt-1">
          {sectionGroups.map((group) => (
            <div key={group.id}>
              <p className="mb-1.5 px-2 text-caption2 font-semibold uppercase tracking-wider text-label-3">
                {group.label}
              </p>
              <div className="group-list">
                {group.items.map(({ key, label, count, degraded, tone }) => {
                  const selected = tab === key;
                  const badgeToneClass = getSectionBadgeToneClass(selected, tone);
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-current={selected ? "page" : undefined}
                      onClick={() => {
                        selectTab(key);
                        setSectionSheetOpen(false);
                      }}
                      className={`flex min-h-[48px] w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-subhead transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring ${
                        selected
                          ? "bg-accent/[0.12] font-semibold text-accent-text"
                          : "font-medium text-label hover:bg-fill active:bg-fill"
                      }`}
                    >
                      <span className="truncate">{label}</span>
                      {degraded ? (
                        <span
                          className="inline-flex shrink-0 items-center text-warning"
                          title={t("admin.unavailable")}
                        >
                          <AlertIcon className="h-4 w-4" />
                          <span className="sr-only">{t("admin.unavailable")}</span>
                        </span>
                      ) : count != null && count > 0 ? (
                        <span
                          className={`inline-flex min-w-[24px] shrink-0 items-center justify-center rounded-full px-2 py-0.5 text-caption2 font-semibold leading-none tabular-nums ${badgeToneClass}`}
                        >
                          {count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </Sheet>

      <ConfirmSheet
        open={pendingConfirm !== null}
        onClose={() => {
          setPendingConfirm(null);
          setConfirmError(null);
        }}
        title={
          pendingConfirm?.kind === "reject_approval"
            ? t("admin.ops.confirmRejectTitle")
            : pendingConfirm?.kind === "blocklist_download"
              ? t("admin.ops.confirmBlocklistTitle")
              : t("admin.ops.confirmRevertTitle")
        }
        message={
          pendingConfirm?.kind === "reject_approval"
            ? t("admin.ops.confirmRejectMessage", { title: pendingConfirm.item.title })
            : pendingConfirm?.kind === "blocklist_download"
              ? t("admin.ops.confirmBlocklistMessage", { title: pendingConfirm.cleanTitle })
              : pendingConfirm?.kind === "revert_mutation"
                ? t("admin.ops.confirmRevertMessage", { title: pendingConfirm.item.title })
                : undefined
        }
        confirmLabel={
          pendingConfirm?.kind === "reject_approval"
            ? t("admin.ops.confirmRejectAction")
            : pendingConfirm?.kind === "blocklist_download"
              ? t("admin.ops.confirmBlocklistAction")
              : t("admin.ops.confirmRevertAction")
        }
        cancelLabel={t("common.cancel")}
        busy={
          pendingConfirm?.kind === "reject_approval"
            ? decidingApprovalId === pendingConfirm.item.id
            : pendingConfirm?.kind === "blocklist_download"
              ? isDownloadActionBusy(pendingConfirm.item, "blocklist_and_research")
              : pendingConfirm?.kind === "revert_mutation"
                ? revertingId === pendingConfirm.item.id
                : false
        }
        destructive
        error={confirmError}
        onConfirm={() => void handleConfirmAdminAction()}
      />

      <Toast toast={toast} showDiagnostics onClose={() => setToast(null)} />
    </div>
  );
}

function ServerStatCard({
  label,
  value,
  unit,
  tone,
  subtext,
}: {
  label: string;
  value: string;
  unit?: string;
  tone?: string;
  subtext?: string;
}) {
  return (
    <div className="min-w-0 rounded-card bg-surface p-4">
      <p className="break-words text-footnote font-medium text-label-2">{label}</p>
      <p className={`mt-1 break-words text-title1 font-bold tabular-nums ${tone ?? "text-label"}`}>
        {value}
        {unit && <span className="ml-1 text-subhead font-medium text-label-2">{unit}</span>}
      </p>
      {subtext && (
        <p className="mt-0.5 line-clamp-2 break-words text-footnote text-label-3">{subtext}</p>
      )}
    </div>
  );
}

function extractFallbackMeter(
  rawQuota: unknown,
  mediaType: "movie" | "show",
): QuotaMeter | null {
  if (!rawQuota || typeof rawQuota !== "object") return null;
  const q = rawQuota as Record<string, unknown>;
  const nested = q[mediaType];
  if (nested && typeof nested === "object") {
    return nested as QuotaMeter;
  }
  return null;
}

export const EscalationCard = memo(function EscalationCard({
  item,
  lang,
  draftsRef,
  saving,
  onUpdateStatus,
}: {
  item: AdminEscalation;
  lang: "el" | "en";
  draftsRef: MutableRefObject<Record<number, string>>;
  saving: boolean;
  onUpdateStatus: (id: number, status: string, reply: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [reply, setReply] = useState(() => draftsRef.current[item.id] ?? "");

  const handleReplyChange = (value: string) => {
    setReply(value);
    if (value) {
      draftsRef.current[item.id] = value;
    } else {
      delete draftsRef.current[item.id];
    }
  };

  const handleStatusSubmit = async (status: "resolved" | "acknowledged") => {
    const ok = await onUpdateStatus(item.id, status, reply);
    if (ok) {
      setReply("");
    }
  };

  return (
    <article className="rounded-card bg-surface p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="min-w-0 whitespace-normal break-words text-body font-semibold text-label">
            {item.user}
          </p>
          <p className="min-w-0 whitespace-normal break-words text-footnote text-label-2">
            {formatDateTime(item.created_at, lang)}
          </p>
        </div>
        <span
          className={`tag shrink-0 ${
            item.status === "open"
              ? "tag-amber"
              : item.status === "resolved"
                ? "tag-green"
                : "tag-gray"
          }`}
        >
          {t(`admin.escalationStatus.${item.status}`, {
            defaultValue: item.status,
          })}
        </span>
      </div>

      <p className="mt-3 text-body text-label">{item.summary}</p>

      {item.context.sessions?.map((session) => (
        <div key={session.session_key} className="mt-3 rounded-[14px] bg-surface-2 p-3.5">
          <p className="text-subhead font-semibold text-label">
            {session.title} · {session.player}
          </p>
          <p className="mt-1 font-mono text-footnote text-label-2">
            {session.diagnosis.decision} · {session.source_resolution ?? "?"} →{" "}
            {session.stream_resolution ?? "?"} ·{" "}
            {(session.bandwidth_kbps / 1000).toFixed(1)} Mbps
          </p>
          {session.diagnosis.reasons.map((reason) => (
            <p key={reason} className="mt-1 text-footnote text-label-2">
              • {reason}
            </p>
          ))}
        </div>
      ))}

      {item.admin_reply && (
        <div className="mt-3 rounded-[14px] bg-accent/[0.1] p-3.5">
          <p className="text-footnote font-semibold text-accent-text">
            {t("admin.ownerReplyLabel")}
          </p>
          <p className="mt-1 text-subhead text-label">{item.admin_reply}</p>
        </div>
      )}

      {item.status !== "resolved" && (
        <div className="mt-4 space-y-2.5 border-t border-sep pt-3">
          <textarea
            rows={2}
            maxLength={1500}
            value={reply}
            onChange={(e) => handleReplyChange(e.target.value)}
            placeholder={t("admin.replyPlaceholder")}
            aria-label={t("admin.replyPlaceholder")}
            className="field resize-none"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleStatusSubmit("resolved")}
              className="btn btn-sm btn-filled"
            >
              {saving ? (
                <Spinner className="h-4 w-4" />
              ) : (
                <CheckIcon className="h-4 w-4 [stroke-width:2.4]" />
              )}
              <span>
                {reply.trim()
                  ? t("admin.sendReplyAndResolve")
                  : t("admin.markResolved")}
              </span>
            </button>
            {item.status === "open" && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleStatusSubmit("acknowledged")}
                className="btn btn-sm btn-gray"
              >
                {t("admin.acknowledge")}
              </button>
            )}
          </div>
        </div>
      )}
    </article>
  );
});

const ApprovalCard = memo(function ApprovalCard({
  item,
  lang,
  busy,
  onApprove,
  onRequestReject,
}: {
  item: AdminApprovalItem;
  lang: "el" | "en";
  busy: boolean;
  onApprove: (item: AdminApprovalItem, note: string) => void;
  onRequestReject: (item: AdminApprovalItem, note: string) => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState("");
  const requester = item.username || item.requester || item.user_id || "—";

  return (
    <article className="rounded-card bg-surface p-4 sm:p-5">
      <div className="flex gap-3.5">
        <Poster
          src={item.thumb}
          alt={item.title}
          className="h-20 w-14 rounded-lg"
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-body font-semibold text-label">{item.title}</h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {requester} ·{" "}
            {item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show")}
          </p>
          {item.created_at && (
            <p className="mt-0.5 text-footnote text-label-3">
              {formatDateTime(item.created_at, lang)}
            </p>
          )}
          {item.reason && (
            <p className="mt-2 rounded-[10px] bg-warning/[0.1] px-2.5 py-1.5 text-footnote text-label-2">
              {item.reason}
            </p>
          )}
        </div>
      </div>

      <div className="mt-3 space-y-2.5 border-t border-sep pt-3">
        <input
          type="text"
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t("admin.ops.approvalNotesPlaceholder")}
          aria-label={t("admin.ops.approvalNotesPlaceholder")}
          className="field"
        />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onApprove(item, note)}
            aria-label={`${t("admin.ops.approve")} — ${item.title}`}
            className="btn btn-sm btn-filled gap-1.5"
          >
            {busy ? <Spinner className="h-4 w-4" /> : <CheckIcon className="h-4 w-4" />}
            <span>{t("admin.ops.approve")}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onRequestReject(item, note)}
            aria-label={`${t("admin.ops.reject")} — ${item.title}`}
            className="btn btn-sm btn-destructive gap-1.5"
          >
            <XIcon className="h-4 w-4" />
            <span>{t("admin.ops.reject")}</span>
          </button>
        </div>
      </div>
    </article>
  );
});

const UserInviteForm = memo(function UserInviteForm({
  libraries,
  selectedLibs,
  librariesError,
  retryingLibraries,
  emailConfigured,
  lang,
  onToggleLibrary,
  onRetryLibraries,
}: {
  libraries: PlexLibrarySection[];
  selectedLibs: Set<number>;
  librariesError: ResolvedAdminError | null;
  retryingLibraries: boolean;
  emailConfigured: boolean;
  lang: "el" | "en";
  onToggleLibrary: (id: number) => void;
  onRetryLibraries: () => void;
}) {
  const { t } = useTranslation();
  const [inviteIdentifier, setInviteIdentifier] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [sendWelcome, setSendWelcome] = useState(true);
  const [inviteLocale, setInviteLocale] = useState<"el" | "en">(lang);
  const [inviteLocaleTouched, setInviteLocaleTouched] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteFeedback, setInviteFeedback] = useState<{
    tone: "success" | "warn" | "error";
    text: string;
    diagnostic?: string;
  } | null>(null);

  useEffect(() => {
    if (!inviteLocaleTouched) {
      setInviteLocale(lang);
    }
  }, [lang, inviteLocaleTouched]);

  const submitInvite = async (mode: "full" | "emailOnly") => {
    const cleanId = inviteIdentifier.trim();
    const cleanEmail = inviteEmail.trim();
    if (mode === "full" && !cleanId) return;
    const effectiveEmail = cleanEmail || (cleanId.includes("@") ? cleanId : "");
    if (mode === "emailOnly" && !effectiveEmail) return;

    setInviting(true);
    setInviteFeedback(null);
    try {
      const res = await api.inviteUser({
        identifier: cleanId,
        email: cleanEmail || null,
        library_section_ids: selectedLibs.size > 0 ? [...selectedLibs] : null,
        send_plex_invite: mode === "full",
        send_welcome_email: mode === "emailOnly" ? true : sendWelcome && emailConfigured,
        locale: inviteLocale,
      });

      const target = res.resolved_username || res.resolved_email || cleanId;
      if (mode === "emailOnly") {
        setInviteFeedback({
          tone: "success",
          text: t("admin.invite.successEmailOnly", { email: res.resolved_email || effectiveEmail }),
        });
      } else if (res.email_sent && res.resolved_email) {
        setInviteFeedback({
          tone: "success",
          text:
            res.plex_status === "already_shared"
              ? t("admin.invite.successAlreadyBoth", { email: res.resolved_email })
              : t("admin.invite.successBoth", { email: res.resolved_email }),
        });
        setInviteIdentifier("");
        setInviteEmail("");
      } else if (res.email_reason === "missing_email") {
        setInviteFeedback({
          tone: "warn",
          text: t("admin.invite.successPlexMissingEmail", { target }),
        });
      } else if (res.email_reason === "send_failed") {
        setInviteFeedback({
          tone: "warn",
          text: t("admin.invite.successPlexEmailFailed", { target }),
        });
      } else {
        setInviteFeedback({
          tone: "success",
          text: t("admin.invite.successPlexOnly", { target }),
        });
        setInviteIdentifier("");
        setInviteEmail("");
      }
    } catch (err) {
      const resolved = resolveAdminError(err, t, t("admin.invite.errorGeneric"));
      setInviteFeedback({
        tone: "error",
        text: resolved.message,
        diagnostic: resolved.diagnostic?.detail,
      });
    } finally {
      setInviting(false);
    }
  };

  return (
    <section className="rounded-card bg-surface p-4 sm:p-5">
      <h2 className="text-body font-semibold text-label">{t("admin.invite.title")}</h2>
      <p className="mt-0.5 text-footnote text-label-2">{t("admin.invite.subtitle")}</p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitInvite("full");
        }}
        className="mt-4 space-y-3"
      >
        <input
          type="text"
          value={inviteIdentifier}
          onChange={(e) => setInviteIdentifier(e.target.value)}
          placeholder={t("admin.invite.identifierPlaceholder")}
          aria-label={t("admin.invite.identifierPlaceholder")}
          className="field"
        />
        <input
          type="email"
          value={inviteEmail}
          onChange={(e) => setInviteEmail(e.target.value)}
          placeholder={t("admin.invite.emailPlaceholder")}
          aria-label={t("admin.invite.emailPlaceholder")}
          className="field"
        />

        {(libraries.length > 0 || librariesError) && (
          <div>
            <p className="mb-2 text-footnote font-medium text-label-2">
              {t("admin.invite.librariesLabel")}
            </p>
            {librariesError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2.5 rounded-[12px] border border-warning/25 bg-warning/[0.1] px-3 py-2"
              >
                <span className="min-w-0 break-words text-footnote text-warning">
                  {librariesError.message}
                </span>
                <button
                  type="button"
                  disabled={retryingLibraries}
                  onClick={onRetryLibraries}
                  className="hit-44 inline-flex shrink-0 items-center justify-center rounded-[8px] border border-warning/45 px-2.5 py-1 text-caption font-medium text-warning transition-colors hover:bg-warning/15 disabled:pointer-events-none disabled:opacity-50"
                >
                  {retryingLibraries ? <Spinner className="h-3.5 w-3.5" /> : t("common.retry")}
                </button>
              </div>
            )}
            {libraries.length > 0 && (
              <div className={`flex flex-wrap gap-2${librariesError ? " mt-2" : ""}`}>
                {libraries.map((lib) => {
                  const active = selectedLibs.has(lib.id);
                  return (
                    <button
                      key={lib.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onToggleLibrary(lib.id)}
                      className="pill"
                    >
                      {lib.title}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {emailConfigured && (
          <div className="space-y-2.5">
            <label className="flex min-h-[44px] cursor-pointer items-center gap-2.5 py-2 text-subhead text-label-2">
              <input
                type="checkbox"
                checked={sendWelcome}
                onChange={(e) => setSendWelcome(e.target.checked)}
                className="hit-44 h-4 w-4 shrink-0 accent-accent"
              />
              <span>{t("admin.invite.sendWelcomeToggle")}</span>
            </label>

            <div>
              <p className="mb-2 text-footnote font-medium text-label-2">
                {t("admin.invite.localeLabel")}
              </p>
              <div className="flex flex-wrap gap-2">
                {(["el", "en"] as const).map((loc) => {
                  const active = inviteLocale === loc;
                  return (
                    <button
                      key={loc}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setInviteLocale(loc);
                        setInviteLocaleTouched(true);
                      }}
                      className="pill"
                    >
                      {t(`admin.invite.localeOption.${loc}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {inviteFeedback && (
          <div
            role={inviteFeedback.tone === "error" ? "alert" : "status"}
            className={`rounded-[12px] px-3.5 py-2.5 text-footnote ${
              inviteFeedback.tone === "success"
                ? "bg-positive/[0.12] text-positive"
                : inviteFeedback.tone === "warn"
                  ? "bg-warning/[0.12] text-warning"
                  : "bg-danger/[0.12] text-danger-text"
            }`}
          >
            <p>{inviteFeedback.text}</p>
            {inviteFeedback.diagnostic && (
              <p className="mt-1.5 break-words font-mono text-caption text-label-2">
                {t("requests.diagnosticLabel")}: {inviteFeedback.diagnostic}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="submit"
            disabled={inviting || !inviteIdentifier.trim()}
            className="btn btn-sm btn-filled gap-1.5"
          >
            {inviting ? (
              <Spinner className="h-4 w-4" />
            ) : (
              <SendIcon className="h-4 w-4" />
            )}
            <span>
              {inviting ? t("admin.invite.sendingBtn") : t("admin.invite.submitBtn")}
            </span>
          </button>

          {emailConfigured &&
            (inviteEmail.trim().includes("@") ||
              inviteIdentifier.trim().includes("@")) && (
              <button
                type="button"
                disabled={inviting}
                onClick={() => void submitInvite("emailOnly")}
                className="btn btn-sm btn-gray"
              >
                {t("admin.invite.emailOnlyBtn")}
              </button>
            )}
        </div>
      </form>
    </section>
  );
});

const UserRow = memo(function UserRow({
  item,
  lang,
  updating,
  onToggleCanRequest,
}: {
  item: AdminUser;
  lang: "el" | "en";
  updating: boolean;
  onToggleCanRequest: (target: AdminUser, next: boolean) => void;
}) {
  const { t } = useTranslation();

  return (
    <li className="row flex-col items-stretch justify-between gap-3 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-body text-label">
          <span className="min-w-0 whitespace-normal break-words font-medium">{item.username}</span>
          {item.role === "admin" && (
            <span className="tag tag-orange">{t("account.owner")}</span>
          )}
        </p>
        <p className="min-w-0 whitespace-normal break-words text-footnote text-label-2">
          {t("admin.lastSeen")}: {formatDateOnly(item.last_seen_at, lang)}
        </p>
        <div className="mt-2 flex flex-wrap gap-1">
          {(
            [
              { key: "tautulli", label: "Tautulli" },
              { key: "pulsarr", label: "Pulsarr" },
              { key: "plex_token", label: "Plex" },
            ] as const
          ).map(({ key, label }) => {
            const isLinked = Boolean(item.linked[key]);
            const linkedStatus = isLinked
              ? t("admin.linkedState.linked")
              : t("admin.linkedState.unlinked");
            return (
              <span
                key={key}
                title={`${label} — ${linkedStatus}`}
                className={`tag px-2 ${isLinked ? "tag-green" : "tag-gray"}`}
              >
                {isLinked ? (
                  <CheckIcon className="h-3 w-3 shrink-0 [stroke-width:2.6]" />
                ) : (
                  <XIcon className="h-3 w-3 shrink-0 opacity-70 [stroke-width:2.2]" />
                )}
                <span>{label}</span>
                <span className="sr-only"> — {linkedStatus}</span>
              </span>
            );
          })}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        <span className="text-footnote text-label-2">
          {t("admin.ops.canRequestLabel")}
        </span>
        <Switch
          checked={item.can_request}
          disabled={updating || item.role === "admin"}
          onChange={(next) => void onToggleCanRequest(item, next)}
          label={`${t("admin.ops.canRequestLabel")} — ${item.username}`}
        />
      </div>
    </li>
  );
});
