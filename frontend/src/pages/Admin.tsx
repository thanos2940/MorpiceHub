import {
  Component,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";

import { ChunkErrorBoundary, LazySheetSlot, retryableLazy } from "../components/ChunkErrorBoundary";

import {
  api,
  isAbortError,
  peekApiCache,
  subscribeApiCache,
  subscribeApiTransport,
  type AdminApprovalItem,
  type AdminApprovalsResponse,
  type AdminAttention,
  type AdminEscalation,
  type AdminOverview,
  type AdminQuotaUser,
  type AdminQuotasResponse,
  type AdminRequest,
  type AdminSessionsResponse,
  type AdminSummary,
  type AdminUser,
  type DownloadTelemetry,
  type GetRequestOptions,
  type IntegrationDiagnostic,
  type PlexLibrariesResponse,
  type PlexLibrarySection,
  type SharedMutationItem,
} from "../api";
import { useAuth } from "../auth";
import { EmptyState } from "../components/EmptyState";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ChevronDown,
  RefreshIcon,
  Spinner,
} from "../components/Icons";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { BarButton, NavBar } from "../components/NavBar";
import { PullToRefresh } from "../components/PullToRefresh";
import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { SidebarSlot } from "../components/SidebarSlot";
import { SnapshotFreshnessNotice } from "../components/SnapshotFreshnessNotice";
import { RowsSkeleton } from "../components/RowsSkeleton";
import {
  AdminCardSkeleton,
  AdminEscalationsSkeleton,
  AdminIntegrationsSkeleton,
  AdminUsersSkeleton,
  StatusGridSkeleton,
} from "./admin/AdminSkeletons";
import type { ToastData } from "../components/Toast";
import { useToast } from "../components/ToastProvider";

const ConfirmSheet = retryableLazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.ConfirmSheet })),
);
const Sheet = retryableLazy(() =>
  import("../components/Sheet").then((m) => ({ default: m.Sheet })),
);
import {
  useOfflineActionGuard,
  type OfflineActionGuard,
} from "../hooks/useOfflineActionGuard";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePolling } from "../hooks/usePolling";
import { useSnapshotSavedAt } from "../hooks/useSnapshotSavedAt";
import { findNeighborCard, useTransitionFocus } from "../hooks/useTransitionFocus";
import {
  resolveAdminError,
  resolvePlexLibrariesError,
  type ResolvedAdminError,
} from "../utils/adminLocalization";
import {
  COMPOSITE_DEGRADED_GROUPS,
  formatDegradedSourceName,
  isCompositeDegradedKeyInMaintenance,
} from "../utils/maintenanceDegraded";
import {
  formatDateOnly,
  formatDateTime,
  guardedActionProps,
  usePerKeyBusy,
} from "./admin/adminFormatters";
import type { IntegrationActionCoordinator } from "./admin/IntegrationsTab";
import { NowStrip } from "./admin/NowStrip";
import { shareStructure } from "./admin/structuralShare";
import type { LazyTab, PendingAdminConfirm, Tab } from "./admin/types";
import { useAdminSnapshots } from "./admin/useAdminSnapshots";

export { formatDateOnly, formatDateTime };

type EscalationFilter = "all" | "open" | "resolved";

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
const SUMMARY_POLL_MS = 60_000;
const OVERVIEW_POLL_MS = 60_000;

// Lazy-load all 8 non-default admin tabs so default /admin (escalations) loads
// without downloading inactive tab UI or tab-exclusive shared chunks.
const ApprovalsTab = retryableLazy(() => import("./admin/ApprovalsTab"));
const DownloadsTab = retryableLazy(() => import("./admin/DownloadsTab"));
const StreamsTab = retryableLazy(() => import("./admin/StreamsTab"));
const QuotasTab = retryableLazy(() => import("./admin/QuotasTab"));
const UsersTab = retryableLazy(() => import("./admin/UsersTab"));
const MutationsTab = retryableLazy(() => import("./admin/MutationsTab"));
const RequestsTab = retryableLazy(() => import("./admin/RequestsTab"));
const IntegrationsTab = retryableLazy(() => import("./admin/IntegrationsTab"));

const LAZY_TAB_PREFETCHERS: Record<LazyTab, () => Promise<unknown>> = {
  approvals: () => import("./admin/ApprovalsTab"),
  downloads: () => import("./admin/DownloadsTab"),
  streams: () => import("./admin/StreamsTab"),
  quotas: () => import("./admin/QuotasTab"),
  users: () => import("./admin/UsersTab"),
  mutations: () => import("./admin/MutationsTab"),
  requests: () => import("./admin/RequestsTab"),
  integrations: () => import("./admin/IntegrationsTab"),
};

const LAZY_TAB_RESETTERS: Record<LazyTab, () => void> = {
  approvals: ApprovalsTab.reset,
  downloads: DownloadsTab.reset,
  streams: StreamsTab.reset,
  quotas: QuotasTab.reset,
  users: UsersTab.reset,
  mutations: MutationsTab.reset,
  requests: RequestsTab.reset,
  integrations: IntegrationsTab.reset,
};

function prefetchAdminTab(target: Tab) {
  if (target === "escalations") return;
  void LAZY_TAB_PREFETCHERS[target]().catch(() => {
    /* Chunk load failures are surfaced by AdminTabErrorBoundary with a retry control. */
  });
}

function renderTabSkeleton(target: Tab) {
  if (target === "streams") return <StatusGridSkeleton />;
  if (target === "escalations") return <AdminEscalationsSkeleton />;
  if (target === "users") return <AdminUsersSkeleton />;
  if (target === "integrations") return <AdminIntegrationsSkeleton />;
  if (CARD_TABS.has(target)) return <AdminCardSkeleton />;
  return <RowsSkeleton />;
}

interface AdminTabErrorBoundaryProps {
  resetKey: Tab;
  errorTitle: string;
  retryLabel: string;
  onRetryChunk: (tab: LazyTab) => void;
  children: ReactNode;
}

export class AdminTabErrorBoundary extends Component<AdminTabErrorBoundaryProps> {
  render() {
    const { resetKey, errorTitle, retryLabel, onRetryChunk, children } = this.props;
    const handleRetry =
      resetKey !== "escalations" ? () => onRetryChunk(resetKey) : undefined;
    return (
      <ChunkErrorBoundary
        variant="card"
        resetKey={resetKey}
        title={errorTitle}
        retryLabel={retryLabel}
        onRetry={handleRetry}
      >
        {children}
      </ChunkErrorBoundary>
    );
  }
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

export function shouldAutoRouteToApprovals(
  overview: Pick<AdminAttention, "open_escalations" | "pending_approvals"> | null | undefined,
): boolean {
  if (!overview) return false;
  return (overview.open_escalations ?? 0) === 0 && (overview.pending_approvals ?? 0) > 0;
}

export function hasUnhealthyIntegration(
  integrations: Record<string, IntegrationDiagnostic>,
): boolean {
  return Object.values(integrations).some(
    (entry) =>
      entry.configured &&
      !entry.maintenance &&
      (!entry.reachable ||
        Boolean(entry.circuit_breaker && entry.circuit_breaker.state !== "closed")),
  );
}

export default function AdminPage() {
  const { t, i18n } = useTranslation();
  const { sessionExpired, offline } = useAuth();
  const offlineGuard = useOfflineActionGuard({ offline });
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const [initialCache] = useState(() => ({
    summary: peekApiCache<AdminSummary>("/admin/summary"),
    overview: peekApiCache<AdminOverview>("/admin/overview"),
    attention: peekApiCache<AdminAttention>("/admin/attention"),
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
    return shouldAutoRouteToApprovals(
      initialCache.summary ?? initialCache.overview ?? initialCache.attention,
    )
      ? "approvals"
      : "escalations";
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

  // Prefetch a deep-linked or newly selected non-default tab chunk in parallel
  // with loadTab so code and data arrive together.
  useEffect(() => {
    prefetchAdminTab(tab);
  }, [tab]);

  const selectTab = useCallback(
    (next: Tab) => {
      userPickedTabRef.current = true;
      autoRoutedRef.current = true;
      prefetchAdminTab(next);
      setPendingConfirm(null);
      setConfirmError(null);
      setTab(next);
      setSearchParams({ tab: next }, { replace: true });
    },
    [setSearchParams],
  );

  const [summary, setSummary] = useState<AdminSummary | null>(() => initialCache.summary ?? null);
  const [overview, setOverview] = useState<AdminOverview | null>(() => initialCache.overview ?? null);
  const shellSummary = summary ?? overview;
  const downloadsSnapshot = useSnapshotSavedAt(() =>
    initialCache.downloads ? Date.now() : null,
  );
  const [downloadsSavedAt, noteDownloadsSnapshot] = downloadsSnapshot;
  const snapshots = useAdminSnapshots(
    {
      escalations: initialCache.escalations,
      approvals: initialCache.approvals,
      requests: initialCache.requests,
      streams: initialCache.sessions,
      integrations: initialCache.integrations ?? initialCache.overview,
      users: initialCache.users,
      quotas: initialCache.quotas,
      mutations: initialCache.mutations,
    },
    downloadsSnapshot,
  );

  useEffect(() => {
    if (!shellSummary || autoRoutedRef.current || userPickedTabRef.current) return;
    autoRoutedRef.current = true;
    if (shouldAutoRouteToApprovals(shellSummary)) {
      prefetchAdminTab("approvals");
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
  }, [shellSummary, setSearchParams]);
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
  const [approvalsMaintenance, setApprovalsMaintenance] = useState(
    () => Boolean(initialCache.approvals?.maintenance),
  );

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

  const [requests, setRequests] = useState<AdminRequest[]>(() => initialCache.requests?.requests ?? []);
  const [users, setUsers] = useState<AdminUser[]>(() => initialCache.users?.users ?? []);

  const [integrations, setIntegrations] = useState<
    Record<string, IntegrationDiagnostic>
  >(() => initialCache.integrations ?? initialCache.overview?.services ?? {});
  const integrationsRef = useRef(integrations);
  integrationsRef.current = integrations;

  // Polls mostly return what is already on screen. Keeping the old references
  // for unchanged branches lets React skip those renders entirely.
  const applySummary = useCallback((next: AdminSummary) => {
    setSummary((prev) => shareStructure(prev, next));
  }, []);
  const applyIntegrations = useCallback((next: Record<string, IntegrationDiagnostic>) => {
    const shared = shareStructure(integrationsRef.current, next);
    integrationsRef.current = shared;
    setIntegrations(shared);
    return shared;
  }, []);
  /** Returns whether the overview carried a usable services map. */
  const applyOverview = useCallback(
    (ov: AdminOverview): boolean => {
      setOverview((prev) => shareStructure(prev, ov));
      if (!ov.services || typeof ov.services !== "object" || Array.isArray(ov.services)) {
        return false;
      }
      applyIntegrations(ov.services);
      return true;
    },
    [applyIntegrations],
  );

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
    if (initialCache.integrations || initialCache.overview?.services) initial.add("integrations");
    return initial;
  });
  const loadedTabsRef = useRef(loadedTabs);
  loadedTabsRef.current = loadedTabs;
  const [tabLoading, setTabLoading] = useState(false);
  const [tabErrors, setTabErrors] = useState<Partial<Record<Tab, ResolvedAdminError>>>({});
  const tabErrorsRef = useRef(tabErrors);
  tabErrorsRef.current = tabErrors;
  const [refreshing, setRefreshing] = useState(false);

  const replyDraftsRef = useRef<Record<number, string>>({});
  const { isBusy: isEscalationBusy, runWithKey: runEscalationAction } = usePerKeyBusy();
  const { showToast, dismissToast } = useToast();
  const { announce } = useLiveAnnouncer();
  const handleTabToast = useCallback(
    (next: ToastData | null) => {
      if (next) showToast(next);
      else dismissToast();
    },
    [showToast, dismissToast],
  );
  const [pendingConfirm, setPendingConfirm] = useState<PendingAdminConfirm | null>(null);
  const [hasOpenedConfirm, setHasOpenedConfirm] = useState(false);

  useEffect(() => {
    if (pendingConfirm !== null) setHasOpenedConfirm(true);
  }, [pendingConfirm]);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const handleRetryChunk = useCallback((target: LazyTab) => {
    LAZY_TAB_RESETTERS[target]();
  }, []);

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
    const markTabRevalidated = (targetTab: Tab) => {
      setLoadedTabs((prev) => (prev.has(targetTab) ? prev : new Set([...prev, targetTab])));
      setTabErrors((prev) => {
        if (!(targetTab in prev)) return prev;
        const next = { ...prev };
        delete next[targetTab];
        return next;
      });
    };

    const unsubscribers = [
      subscribeApiCache<AdminSummary>("/admin/summary", (s) => {
        if (s) applySummary(s);
      }),
      subscribeApiCache<AdminOverview>("/admin/overview", (ov) => {
        if (!ov) return;
        if (applyOverview(ov)) {
          snapshots.note("integrations", ov);
          markTabRevalidated("integrations");
        }
      }),
      subscribeApiCache<{ escalations: AdminEscalation[] }>("/admin/escalations", (data) => {
        if (!data) return;
        setEscalations(data.escalations);
        snapshots.note("escalations", data);
        markTabRevalidated("escalations");
      }),
      subscribeApiCache<AdminApprovalsResponse>("/admin/approvals", (data) => {
        if (!data) return;
        setApprovalsConfigured(data.configured);
        setApprovalsMaintenance(Boolean(data.maintenance));
        setApprovals(data.approvals ?? []);
        snapshots.note("approvals", data);
        markTabRevalidated("approvals");
      }),
      subscribeApiCache<AdminQuotasResponse>("/admin/quotas", (data) => {
        if (!data) return;
        setQuotasConfigured(data.configured);
        setQuotasMaintenance(Boolean(data.maintenance));
        setQuotas(data.users ?? []);
        setQuotasDegraded(data.maintenance ? {} : (data.degraded ?? {}));
        snapshots.note("quotas", data);
        markTabRevalidated("quotas");
      }),
      subscribeApiCache<{ mutations: SharedMutationItem[] }>("/admin/shared-mutations", (data) => {
        if (!data) return;
        setMutations(data.mutations ?? []);
        snapshots.note("mutations", data);
        markTabRevalidated("mutations");
      }),
      subscribeApiCache<{ requests: AdminRequest[] }>("/admin/requests", (data) => {
        if (!data) return;
        setRequests(data.requests);
        snapshots.note("requests", data);
        markTabRevalidated("requests");
      }),
      subscribeApiCache<{ users: AdminUser[] }>("/admin/users", (data) => {
        if (!data) return;
        setUsers(data.users);
        snapshots.note("users", data);
        markTabRevalidated("users");
      }),
      subscribeApiCache<PlexLibrariesResponse>("/admin/plex/libraries", (data) => {
        if (!data) return;
        applyLibrariesResponse(data);
      }),
    ];

    return () => {
      for (const unsub of unsubscribers) {
        unsub();
      }
    };
  }, [applyLibrariesResponse, applyOverview, applySummary, snapshots]);

  const loadSummary = useCallback(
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
        const s = await api.adminSummary(opts);
        if (!signal?.aborted) applySummary(s);
      } catch {
        /* Summary bar is supplementary; tab requests surface explicit errors. */
      }
    },
    [applySummary],
  );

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
        if (!signal?.aborted) {
          if (applyOverview(ov)) {
            snapshots.note("integrations", ov);
            setLoadedTabs((prev) =>
              prev.has("integrations") ? prev : new Set([...prev, "integrations"]),
            );
            setTabErrors((prev) => {
              if (!("integrations" in prev)) return prev;
              const next = { ...prev };
              delete next.integrations;
              return next;
            });
          }
        }
      } catch {
        /* Overview diagnostics are supplementary; StreamsTab surfaces session errors. */
      }
    },
    [applyOverview, snapshots],
  );

  const tabAbortRef = useRef<AbortController | null>(null);
  const tabReqIdRef = useRef(0);
  const integrationGenRef = useRef(0);
  const integrationActionsInFlightRef = useRef(0);
  const integrationForceAbortRef = useRef<AbortController | null>(null);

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
      let integrationGen: number | null = null;
      if (targetTab === "integrations") {
        integrationForceAbortRef.current?.abort();
        integrationForceAbortRef.current = null;
        integrationGen = ++integrationGenRef.current;
      }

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
      const isStale = () =>
        reqId !== tabReqIdRef.current ||
        controller.signal.aborted ||
        (integrationGen !== null && integrationGen !== integrationGenRef.current);

      // A background poll retrying a tab that already shows its error keeps that
      // error up; swapping it for a skeleton would flash and re-announce it.
      const quiet =
        silent || (revalidate === "await" && Boolean(tabErrorsRef.current[targetTab]));
      if (!quiet) {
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
          snapshots.note("escalations", e);
        } else if (targetTab === "approvals") {
          const a = await api.adminApprovals(opts);
          if (isStale()) return;
          setApprovalsConfigured(a.configured);
          setApprovalsMaintenance(Boolean(a.maintenance));
          setApprovals(a.approvals ?? []);
          snapshots.note("approvals", a);
        } else if (targetTab === "downloads") {
          const d = await api.adminDownloads(opts);
          if (isStale()) return;
          setDownloads(d);
          noteDownloadsSnapshot(d);
        } else if (targetTab === "streams") {
          const s = await api.adminSessions(opts);
          if (isStale()) return;
          setSessionsData(s);
          snapshots.note("streams", s);
        } else if (targetTab === "quotas") {
          const q = await api.adminQuotas(opts);
          if (isStale()) return;
          setQuotasConfigured(q.configured);
          setQuotasMaintenance(Boolean(q.maintenance));
          setQuotas(q.users ?? []);
          setQuotasDegraded(q.maintenance ? {} : (q.degraded ?? {}));
          snapshots.note("quotas", q);
        } else if (targetTab === "mutations") {
          const m = await api.adminSharedMutations(opts);
          if (isStale()) return;
          setMutations(m.mutations ?? []);
          snapshots.note("mutations", m);
        } else if (targetTab === "requests") {
          const r = await api.requestAudit(opts);
          if (isStale()) return;
          setRequests(r.requests);
          snapshots.note("requests", r);
        } else if (targetTab === "users") {
          const libReqId = ++librariesReqIdRef.current;
          const [uRes, lRes] = await Promise.allSettled([
            api.adminUsers(opts),
            api.plexLibraries(opts),
          ]);
          if (isStale()) return;
          if (uRes.status === "fulfilled") {
            setUsers(uRes.value.users);
            snapshots.note("users", uRes.value);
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
          const fresh = await api.integrations(force, {
            signal: controller.signal,
            ...(revalidate ? { revalidate } : {}),
          });
          if (isStale()) return;
          const known = integrationsRef.current;
          const i = applyIntegrations(fresh);
          if (i !== known) {
            setOverview((prev) => (prev ? { ...prev, services: i } : prev));
          }
          snapshots.note("integrations", fresh);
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
          showToast({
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
        if (!quiet) {
          if (reqId === tabReqIdRef.current && !controller.signal.aborted) {
            setTabLoading(false);
          }
        }
      }
    },
    [
      applyIntegrations,
      applyLibrariesResponse,
      noteDownloadsSnapshot,
      showToast,
      snapshots,
      t,
    ],
  );

  const isLiveTab = LIVE_TABS.has(tab);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const sessionExpiredRef = useRef(sessionExpired);
  sessionExpiredRef.current = sessionExpired;

  const pollShell = useCallback(
    async (signal: AbortSignal) => {
      if (tabRef.current === "streams") {
        await loadOverview(false, signal, "await");
      } else {
        await loadSummary(false, signal, "await");
      }
    },
    [loadOverview, loadSummary],
  );

  usePolling(pollShell, {
    activeMs: SUMMARY_POLL_MS,
    enabled: !sessionExpired,
  });

  const hasActiveIntegrationIssue = useMemo(
    () => hasUnhealthyIntegration(integrations),
    [integrations],
  );

  const prevTabRef = useRef<Tab | null>(null);
  useEffect(() => {
    const prev = prevTabRef.current;
    prevTabRef.current = tab;
    let overviewController: AbortController | null = null;
    if (tab === "streams" && prev !== null && prev !== "streams" && !sessionExpiredRef.current) {
      overviewController = new AbortController();
      void loadOverview(false, overviewController.signal);
    }
    if (LIVE_TABS.has(tab)) {
      // Switching directly between two live tabs keeps `usePolling` enabled,
      // so trigger an immediate fetch for the newly selected live tab.
      if (prev !== null && prev !== tab && LIVE_TABS.has(prev)) {
        void loadTab(tab);
      }
      if (overviewController) {
        return () => {
          overviewController.abort();
        };
      }
      return;
    }
    void loadTab(tab);
    return () => {
      tabReqIdRef.current += 1;
      tabAbortRef.current?.abort();
      tabAbortRef.current = null;
    };
  }, [tab, loadTab, loadOverview]);

  const pollLiveTab = useCallback(
    async (signal: AbortSignal) => {
      const current = tabRef.current;
      if (!LIVE_TABS.has(current)) return;
      if (current === "integrations" && integrationActionsInFlightRef.current > 0) return;
      await loadTab(current, false, signal, loadedTabsRef.current.has(current), "await");
    },
    [loadTab],
  );

  const isLiveActive =
    (tab === "streams" &&
      ((sessionsData?.sessions.length ?? 0) > 0 ||
        (sessionsData?.server_load?.stream_count ?? 0) > 0)) ||
    (tab === "downloads" && (downloads?.downloads.length ?? 0) > 0) ||
    (tab === "integrations" && hasActiveIntegrationIssue);

  usePolling(pollLiveTab, {
    activeMs: LIVE_ACTIVE_POLL_MS,
    // Healthy integrations change rarely; an outage drops to the active cadence.
    idleMs: tab === "integrations" ? OVERVIEW_POLL_MS : LIVE_IDLE_POLL_MS,
    isActive: isLiveActive,
    enabled: isLiveTab && !sessionExpired,
  });

  const refreshActiveTab = useCallback(async () => {
    const shellTask = tab === "streams" ? loadOverview(true) : loadSummary(true);
    await Promise.all([shellTask, loadTab(tab, true)]);
  }, [loadSummary, loadOverview, loadTab, tab]);

  // usePolling pulls the summary, overview and live tabs forward itself;
  // only non-live tabs need a direct reload when connectivity recovers.
  useEffect(() => {
    return subscribeApiTransport((event) => {
      if (event.type !== "reconnect") return;
      const current = tabRef.current;
      if (!LIVE_TABS.has(current)) {
        void loadTab(current);
      }
    });
  }, [loadTab]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    announce(t("common.pullRefreshing", { defaultValue: "Refreshing…" }), "polite");
    try {
      await refreshActiveTab();
    } finally {
      setRefreshing(false);
    }
  };

  const cancelIntegrationTabRequests = useCallback((abortForceRefresh = true) => {
    integrationGenRef.current += 1;
    if (tabRef.current === "integrations") {
      tabReqIdRef.current += 1;
      if (tabAbortRef.current) {
        tabAbortRef.current.abort();
        tabAbortRef.current = null;
        setTabLoading(false);
      }
    }
    if (abortForceRefresh) {
      integrationForceAbortRef.current?.abort();
      integrationForceAbortRef.current = null;
    }
    return integrationGenRef.current;
  }, []);

  const integrationCoordinator = useMemo<IntegrationActionCoordinator>(
    () => ({
      beginAction: ({ abortController } = {}) => {
        integrationActionsInFlightRef.current += 1;
        const nextGen = cancelIntegrationTabRequests(true);
        if (abortController) {
          integrationForceAbortRef.current = abortController;
        }
        return nextGen;
      },
      advanceGeneration: ({ abortForceRefresh = true } = {}) =>
        cancelIntegrationTabRequests(abortForceRefresh),
      endAction: (abortController) => {
        if (abortController && integrationForceAbortRef.current === abortController) {
          integrationForceAbortRef.current = null;
        }
        integrationActionsInFlightRef.current = Math.max(
          0,
          integrationActionsInFlightRef.current - 1,
        );
      },
      isCurrentGeneration: (generation) => generation === integrationGenRef.current,
    }),
    [cancelIntegrationTabRequests],
  );

  const onIntegrationActionComplete = useCallback(
    (service: string) => {
      cancelIntegrationTabRequests(true);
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
      void loadSummary(true);
    },
    [cancelIntegrationTabRequests, loadSummary],
  );

  const updateEscalation = useCallback(
    async (id: number, status: string, reply: string): Promise<boolean> => {
      const replyText = reply.trim();
      const saved = await runEscalationAction(id, async () => {
        dismissToast();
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
          showToast({
            id: `esc-${Date.now()}-${id}`,
            type: "success",
            title:
              status === "resolved"
                ? t("admin.escalationResolvedToast")
                : t("admin.escalationAcknowledgedToast"),
            message: replyText || `#${id}`,
          });
          void loadSummary();
          return true;
        } catch (err) {
          const resolved = resolveAdminError(err, t, t("admin.escalationUpdateFailed"));
          showToast({
            id: `esc-err-${Date.now()}-${id}`,
            type: "error",
            title: t("common.error"),
            message: resolved.message,
            diagnostic: resolved.diagnostic,
          });
          return false;
        }
      });
      return saved ?? false;
    },
    [t, loadSummary, runEscalationAction, showToast, dismissToast],
  );

  const escalationsRef = useRef<HTMLDivElement>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();
  const handleUpdateEscalation = useCallback(
    async (
      id: number,
      status: string,
      reply: string,
      button: HTMLElement,
    ): Promise<boolean> => {
      const card = button.closest("article");
      const neighbor = findNeighborCard(button);
      const resolveButton = button.parentElement?.querySelector<HTMLElement>("button") ?? null;
      const saved = await updateEscalation(id, status, reply);
      captureTrigger(button);
      // The filter may hide the card, and its buttons go once it is resolved.
      scheduleFocus([button, resolveButton, card, neighbor, escalationsRef]);
      return saved;
    },
    [captureTrigger, scheduleFocus, updateEscalation],
  );

  const handleRequestConfirm = useCallback((confirm: PendingAdminConfirm) => {
    setConfirmError(null);
    setPendingConfirm(confirm);
  }, []);

  const handleConfirmAdminAction = async () => {
    if (!pendingConfirm || confirmBusy) return;
    // The sheet can already be open when the connection drops.
    if (offlineGuard.offline) {
      setConfirmError(offlineGuard.hintText);
      return;
    }
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const ok = await pendingConfirm.onConfirm(setConfirmError);
      if (ok) {
        setPendingConfirm(null);
        setConfirmError(null);
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleReloadOverview = useCallback(
    (force = false) => {
      void loadSummary(force);
    },
    [loadSummary],
  );

  const handleRemoveApproval = useCallback((id: string) => {
    setApprovals((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const handleRefreshDownloads = useCallback(async () => {
    await Promise.all([loadTab("downloads", true), loadSummary()]);
  }, [loadTab, loadSummary]);

  const handleRetryApprovals = useCallback(() => {
    void Promise.all([loadTab("approvals", true), loadSummary(true)]);
  }, [loadTab, loadSummary]);

  const handleRetryStreams = useCallback(() => {
    void Promise.all([loadTab("streams", true), loadOverview(true)]);
  }, [loadTab, loadOverview]);

  const handleRetryQuotas = useCallback(() => {
    void Promise.all([loadTab("quotas", true), loadSummary(true)]);
  }, [loadTab, loadSummary]);

  const handleReloadMutations = useCallback(async () => {
    await loadTab("mutations", true);
  }, [loadTab]);

  const handleUserUpdated = useCallback((updated: AdminUser) => {
    setUsers((prev) => prev.map((u) => (u.id === updated.id ? updated : u)));
  }, []);

  const handleSetIntegrations = useCallback<
    Dispatch<SetStateAction<Record<string, IntegrationDiagnostic>>>
  >(
    (nextOrUpdater) => {
      const next = applyIntegrations(
        typeof nextOrUpdater === "function"
          ? nextOrUpdater(integrationsRef.current)
          : nextOrUpdater,
      );
      setOverview((prev) => (prev ? { ...prev, services: next } : prev));
    },
    [applyIntegrations],
  );

  const handleMarkIntegrationsLoaded = useCallback(() => {
    setLoadedTabs((prev) => (prev.has("integrations") ? prev : new Set([...prev, "integrations"])));
  }, []);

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

  const isDesktop = useMediaQuery("(min-width: 1024px)", true);
  const [sectionSheetOpen, setSectionSheetOpen] = useState(false);
  const [hasOpenedSectionSheet, setHasOpenedSectionSheet] = useState(false);
  useEffect(() => {
    if (sectionSheetOpen) setHasOpenedSectionSheet(true);
  }, [sectionSheetOpen]);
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
    const maintenanceMap = summary?.maintenance;
    const isDegradedKeyInMaintenance = (key: string): boolean => {
      if (maintenanceMap) {
        if (maintenanceMap[key]) return true;
        const group = COMPOSITE_DEGRADED_GROUPS[key];
        if (group && group.every((svc) => Boolean(maintenanceMap[svc]))) {
          return true;
        }
      }
      if (overview?.services) {
        if (overview.services[key]?.maintenance) return true;
        if (isCompositeDegradedKeyInMaintenance(key, overview.services)) return true;
      }
      return false;
    };
    const degradedMap = shellSummary
      ? Object.fromEntries(
          Object.entries(shellSummary.degraded ?? {}).filter(
            ([key]) => !isDegradedKeyInMaintenance(key),
          ),
        )
      : {};
    const keys = Object.keys(degradedMap);
    const names = keys
      .map((k) => formatDegradedSourceName(k, t))
      .filter(Boolean)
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
  }, [shellSummary, summary, overview, t]);

  const adminDegradedBanner = useMemo(() => {
    if (tab === "integrations") return null;

    const quotasDegradedKeys = Object.keys(quotasDegraded);
    if (tab === "quotas" && quotasConfigured && !quotasMaintenance && quotasDegradedKeys.length > 0) {
      const quotasDegradedSet = new Set(quotasDegradedKeys.map((k) => k.toLowerCase()));
      const hasOtherDegraded = degradedKeys.some((k) => !quotasDegradedSet.has(k.toLowerCase()));
      const combinedKeys = Array.from(new Set([...quotasDegradedKeys, ...degradedKeys]));
      const combinedNames = combinedKeys.map((k) => formatDegradedSourceName(k, t)).join(", ");
      const message = hasOtherDegraded
        ? `${t("admin.degradedBannerTitle", { services: combinedNames })} — ${t("admin.quotasDegradedBanner")}`
        : t("admin.quotasDegradedBanner");
      return {
        message,
        action: "retry_quotas" as const,
      };
    }

    const downloadsDegradedKeys = Object.keys(downloads?.degraded ?? {});
    if (
      tab === "downloads" &&
      !downloads?.maintenance &&
      downloads?.available !== false &&
      downloadsDegradedKeys.length > 0
    ) {
      const downloadsServices = downloadsDegradedKeys.map((k) => formatDegradedSourceName(k, t)).join(", ");
      const downloadsDegradedSet = new Set([
        "downloads",
        ...downloadsDegradedKeys.map((k) => k.toLowerCase()),
      ]);
      const otherKeys = degradedKeys.filter((k) => !downloadsDegradedSet.has(k.toLowerCase()));
      const baseMessage = t("status.downloadsPartialWarning", { services: downloadsServices });
      const message =
        otherKeys.length > 0
          ? `${baseMessage} — ${t("admin.degradedBannerTitle", {
              services: otherKeys.map((k) => formatDegradedSourceName(k, t)).join(", "),
            })}`
          : baseMessage;
      return {
        message,
        action: "refresh_downloads" as const,
      };
    }

    if (tab === "streams") {
      // The Server Health hero reports Tautulli itself, with its own retry.
      const otherKeys = degradedKeys.filter((k) => k !== "tautulli");
      if (otherKeys.length === 0) return null;
      return {
        message: t("admin.degradedBannerTitle", {
          services: otherKeys.map((k) => formatDegradedSourceName(k, t)).join(", "),
        }),
        action: null,
      };
    }

    if (degradedKeys.length > 0) {
      return {
        message: t("admin.degradedBannerTitle", { services: degradedNames }),
        action: null,
      };
    }

    return null;
  }, [tab, quotasConfigured, quotasMaintenance, quotasDegraded, downloads, degradedKeys, degradedNames, t]);

  const { sectionGroups, tabs, tabIndexByKey } = useMemo(() => {
    const groups: SectionGroup[] = [
      {
        id: "inbox",
        label: t("admin.groups.inbox"),
        items: [
          {
            key: "escalations",
            label: t("admin.escalations"),
            count: shellSummary?.open_escalations,
            tone: "warning",
          },
          {
            key: "approvals",
            label: t("admin.ops.approvalsTab"),
            count: shellSummary?.pending_approvals,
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
            count: shellSummary?.active_streams,
            degraded: streamsDegraded,
            tone: "neutral",
          },
          {
            key: "downloads",
            label: t("admin.ops.downloadsTab"),
            count: shellSummary?.stuck_downloads,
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
  }, [t, shellSummary, approvalsDegraded, streamsDegraded, downloadsDegraded]);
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
  // Downloads prints its own snapshot line above its cards.
  const showSnapshotNotice =
    loadedTabs.has(tab) &&
    (offline || (tab === "streams" && Boolean(currentTabError))) &&
    !(tab === "downloads" && (downloads?.downloads.length ?? 0) > 0);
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
                <div key={group.id} role="none">
                  <p
                    aria-hidden="true"
                    className="mb-1 px-3 text-caption2 font-semibold uppercase tracking-wider text-label-3"
                  >
                    {group.label}
                  </p>
                  <div role="none" className="space-y-0.5">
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
                          className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-left text-footnote font-medium transition-[background-color,border-color,color,box-shadow] ${
                            selected
                              ? "border-accent/25 bg-accent/[0.12] text-accent-text shadow-[inset_0_1px_0_color-mix(in_srgb,var(--color-accent)_25%,transparent)]"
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
          <BarButton
            label={t("requests.refresh")}
            busy={refreshing}
            onClick={() => void handleManualRefresh()}
          >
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
                <ChevronDown
                  className={`h-5 w-5 text-label-3 transition-transform duration-300 ease-smooth [stroke-width:2.2] ${
                    sectionSheetOpen ? "rotate-180" : ""
                  }`}
                />
              </span>
            </button>
          </div>
        )}

        {adminDegradedBanner && tab !== "integrations" && (
          <div
            role="status"
            className="mt-3 rounded-[14px] border border-warning/30 bg-warning/[0.11] px-3.5 py-2.5 text-footnote text-warning"
          >
            <div className="flex items-start gap-2.5">
              <AlertIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                <span className="min-w-0 break-words font-medium leading-snug">
                  {adminDegradedBanner.message}
                </span>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
                  {adminDegradedBanner.action === "retry_quotas" && (
                    <button
                      type="button"
                      onClick={handleRetryQuotas}
                      className="hit-44 inline-flex min-h-[44px] items-center justify-center rounded-full bg-warning/15 px-3.5 py-2 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/20 active:scale-[0.98] active:bg-warning/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      {t("common.retry")}
                    </button>
                  )}
                  {adminDegradedBanner.action === "refresh_downloads" && (
                    <button
                      type="button"
                      onClick={() => void handleRefreshDownloads()}
                      className="hit-44 inline-flex min-h-[44px] items-center justify-center rounded-full bg-warning/15 px-3.5 py-2 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/20 active:scale-[0.98] active:bg-warning/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      {t("requests.refresh")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => selectTab("integrations")}
                    className="hit-44 inline-flex min-h-[44px] items-center justify-center rounded-full bg-warning/15 px-3.5 py-2 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/20 active:scale-[0.98] active:bg-warning/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {t("admin.degradedBannerAction")}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </NavBar>

      <NowStrip
        escalations={shellSummary?.open_escalations}
        approvals={shellSummary?.pending_approvals}
        streams={shellSummary?.active_streams}
        stuckDownloads={shellSummary?.stuck_downloads}
        approvalsUnavailable={approvalsDegraded}
        streamsUnavailable={streamsDegraded}
        downloadsUnavailable={downloadsDegraded}
        activeTab={tab}
        onSelect={selectTab}
      />

      <AdminPanelContainer isDesktop={isDesktop} tab={tab}>
        {(showSnapshotNotice || offline) && (
          <div className="mb-3 space-y-1 px-1">
            {showSnapshotNotice && <SnapshotFreshnessNotice savedAt={snapshots.savedAt(tab)} />}
            {offline && (
              <p id={offlineGuard.hintId} className="text-footnote text-label-2">
                {offlineGuard.hintText}
              </p>
            )}
          </div>
        )}
        {tabLoading && !loadedTabs.has(tab) ? (
          renderTabSkeleton(tab)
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
          <AdminTabErrorBoundary
            resetKey={tab}
            errorTitle={t("admin.loadError")}
            retryLabel={t("common.retry")}
            onRetryChunk={handleRetryChunk}
          >
            <div key={tab} className="animate-tab-content-in">
              {tab !== "streams" && currentTabError && loadedTabs.has(tab) && (
                <InlineErrorBanner
                  message={currentTabError.message}
                  onRetry={() => void loadTab(tab, true)}
                  retrying={refreshing || tabLoading}
                  className="mb-4"
                />
              )}
              {tab === "escalations" ? (
                <div ref={escalationsRef} tabIndex={-1} className="space-y-4 outline-none">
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

                  {escalations.length === 0 ? (
                    <EmptyState
                      framed
                      icon={<ChatIcon className="h-7 w-7" />}
                      title={t("admin.noEscalations")}
                      blurb={t("admin.noEscalationsBlurb")}
                    />
                  ) : filteredEscalations.length === 0 && escalationFilter !== "all" ? (
                    <EmptyState
                      framed
                      icon={<ChatIcon className="h-7 w-7" />}
                      title={t("admin.noEscalationsForFilter")}
                      blurb={t("admin.noEscalationsForFilterBlurb")}
                      action={
                        <button
                          type="button"
                          onClick={() => setEscalationFilter("all")}
                          className="btn btn-sm btn-gray"
                        >
                          {t("admin.showAllEscalations")}
                        </button>
                      }
                    />
                  ) : (
                    <div className="space-y-3">
                      {filteredEscalations.map((item) => (
                        <EscalationCard
                          key={item.id}
                          item={item}
                          lang={lang}
                          draftsRef={replyDraftsRef}
                          saving={isEscalationBusy(item.id)}
                          offlineGuard={offlineGuard}
                          onUpdateStatus={handleUpdateEscalation}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <Suspense fallback={renderTabSkeleton(tab)}>
                  {tab === "approvals" && (
                    <ApprovalsTab
                      approvals={approvals}
                      approvalsConfigured={approvalsConfigured}
                      approvalsMaintenance={approvalsMaintenance}
                      retrying={refreshing || tabLoading}
                      onRetry={handleRetryApprovals}
                      lang={lang}
                      offlineGuard={offlineGuard}
                      onRemoveApproval={handleRemoveApproval}
                      onRequestConfirm={handleRequestConfirm}
                      onToast={handleTabToast}
                      onReloadOverview={handleReloadOverview}
                    />
                  )}

                  {tab === "downloads" && (
                    <DownloadsTab
                      downloads={downloads}
                      lang={lang}
                      offline={offline}
                      snapshotSavedAt={offline ? downloadsSavedAt : null}
                      onRequestConfirm={handleRequestConfirm}
                      onToast={handleTabToast}
                      onRefreshDownloads={handleRefreshDownloads}
                    />
                  )}

                  {tab === "streams" && (
                    <StreamsTab
                      overview={overview}
                      sessionsData={sessionsData}
                      hasStreamsError={Boolean(tabErrors.streams)}
                      streamsErrorMessage={tabErrors.streams?.message}
                      offline={offline}
                      retrying={refreshing || tabLoading}
                      onRetry={handleRetryStreams}
                    />
                  )}

                  {tab === "quotas" && (
                    <QuotasTab
                      quotas={quotas}
                      quotasConfigured={quotasConfigured}
                      quotasMaintenance={quotasMaintenance}
                      retrying={refreshing || tabLoading}
                      onRetry={handleRetryQuotas}
                    />
                  )}

                  {tab === "mutations" && (
                    <MutationsTab
                      mutations={mutations}
                      lang={lang}
                      offlineGuard={offlineGuard}
                      onRequestConfirm={handleRequestConfirm}
                      onToast={handleTabToast}
                      onReloadMutations={handleReloadMutations}
                    />
                  )}

                  {tab === "requests" && (
                    <RequestsTab requests={requests} lang={lang} />
                  )}

                  {tab === "users" && (
                    <UsersTab
                      users={users}
                      libraries={libraries}
                      selectedLibs={selectedLibs}
                      librariesError={librariesError}
                      retryingLibraries={retryingLibraries}
                      emailConfigured={emailConfigured}
                      lang={lang}
                      offlineGuard={offlineGuard}
                      onToggleLibrary={toggleLibrary}
                      onRetryLibraries={handleRetryLibraries}
                      onUserUpdated={handleUserUpdated}
                      onToast={handleTabToast}
                    />
                  )}

                  {tab === "integrations" && (
                    <IntegrationsTab
                      integrations={integrations}
                      lang={lang}
                      offlineGuard={offlineGuard}
                      onSetIntegrations={handleSetIntegrations}
                      onMarkLoaded={handleMarkIntegrationsLoaded}
                      onReloadOverview={handleReloadOverview}
                      onIntegrationActionComplete={onIntegrationActionComplete}
                      integrationCoordinator={integrationCoordinator}
                      onToast={handleTabToast}
                    />
                  )}
                </Suspense>
              )}
            </div>
          </AdminTabErrorBoundary>
        )}
      </AdminPanelContainer>

      {(hasOpenedSectionSheet || sectionSheetOpen) && (
        <LazySheetSlot
          chunk={Sheet}
          open={sectionSheetOpen}
          onClose={() => setSectionSheetOpen(false)}
        >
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
        </LazySheetSlot>
      )}

      {(hasOpenedConfirm || pendingConfirm !== null) && (
        <LazySheetSlot
          chunk={ConfirmSheet}
          open={pendingConfirm !== null}
          onClose={() => {
            setPendingConfirm(null);
            setConfirmError(null);
          }}
        >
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
            busy={confirmBusy}
            destructive
            error={confirmError}
            onConfirm={() => void handleConfirmAdminAction()}
          />
        </LazySheetSlot>
      )}
    </div>
  );
}

export const EscalationCard = memo(function EscalationCard({
  item,
  lang,
  draftsRef,
  saving,
  offlineGuard,
  onUpdateStatus,
}: {
  item: AdminEscalation;
  lang: "el" | "en";
  draftsRef: MutableRefObject<Record<number, string>>;
  saving: boolean;
  offlineGuard?: OfflineActionGuard;
  onUpdateStatus: (
    id: number,
    status: string,
    reply: string,
    button: HTMLElement,
  ) => Promise<boolean>;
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

  const handleStatusSubmit = async (
    status: "resolved" | "acknowledged",
    button: HTMLElement,
  ) => {
    const ok = await onUpdateStatus(item.id, status, reply, button);
    if (ok) {
      setReply("");
    }
  };

  return (
    <article tabIndex={-1} className="rounded-card bg-surface p-4 sm:p-5">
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
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              {...guardedActionProps(offlineGuard, saving)}
              onClick={(event) => void handleStatusSubmit("resolved", event.currentTarget)}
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
                {...guardedActionProps(offlineGuard, saving)}
                onClick={(event) => void handleStatusSubmit("acknowledged", event.currentTarget)}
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
