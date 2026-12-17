import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import {
  api,
  isAbortError,
  peekApiCache,
  subscribeApiCache,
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
  type PlaybackSession,
  type PlexLibrarySection,
  type QuotaMeter,
  type ServerLoad,
  type SharedMutationItem,
} from "../api";
import {
  AlertIcon,
  BookmarkIcon,
  ChatIcon,
  CheckIcon,
  DownloadIcon,
  FilmIcon,
  FlameIcon,
  HistoryIcon,
  PlayIcon,
  RefreshIcon,
  SendIcon,
  SlidersIcon,
  Spinner,
  XIcon,
} from "../components/Icons";
import { EmptyState } from "../components/EmptyState";
import { BarButton, NavBar } from "../components/NavBar";
import { PullToRefresh } from "../components/PullToRefresh";
import { QuotaMeterRow } from "../components/QuotaMeterRow";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { ConfirmSheet } from "../components/Sheet";
import { AdminCardSkeleton, RowsSkeleton } from "../components/Skeleton";
import { useStuckCopy } from "../components/StuckNotice";
import { Switch } from "../components/Switch";
import { Toast, type ToastData } from "../components/Toast";
import {
  canBlocklistDownload,
  canResumeDownload,
  getDownloadItemKey,
  useDownloadRemediation,
} from "../hooks/useDownloadRemediation";
import {
  formatMutationTitle,
  resolveAdminError,
  resolveProbeError,
  type ResolvedAdminError,
} from "../utils/adminLocalization";
import { getCleanMediaTitle } from "../utils/media";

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
  | { kind: "reject_approval"; item: AdminApprovalItem }
  | { kind: "blocklist_download"; item: DownloadItem; cleanTitle: string }
  | { kind: "revert_mutation"; item: SharedMutationItem };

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

export default function AdminPage() {
  const { t, i18n } = useTranslation();
  const getStuckCopy = useStuckCopy();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const initialTabParam = searchParams.get("tab") as Tab | null;
  const [tab, setTab] = useState<Tab>(
    initialTabParam && VALID_TABS.includes(initialTabParam) ? initialTabParam : "escalations",
  );

  useEffect(() => {
    const param = searchParams.get("tab") as Tab | null;
    if (param && VALID_TABS.includes(param) && param !== tab) {
      setTab(param);
    }
  }, [searchParams, tab]);

  const selectTab = (next: Tab) => {
    setTab(next);
    if (searchParams.has("tab")) {
      setSearchParams({ tab: next }, { replace: true });
    }
  };

  const cachedOverview = peekApiCache<AdminOverview>("/admin/overview");
  const cachedEscalations = peekApiCache<{ escalations: AdminEscalation[] }>("/admin/escalations");
  const cachedApprovals = peekApiCache<AdminApprovalsResponse>("/admin/approvals");
  const cachedDownloads = peekApiCache<DownloadTelemetry>("/admin/downloads");
  const cachedSessions = peekApiCache<AdminSessionsResponse>("/admin/sessions");
  const cachedQuotas = peekApiCache<AdminQuotasResponse>("/admin/quotas");
  const cachedMutations = peekApiCache<{ mutations: SharedMutationItem[] }>(
    "/admin/shared-mutations",
  );
  const cachedRequests = peekApiCache<{ requests: AdminRequest[] }>("/admin/requests");
  const cachedUsers = peekApiCache<{ users: AdminUser[] }>("/admin/users");
  const cachedLibraries = peekApiCache<{
    libraries: PlexLibrarySection[];
    email_configured: boolean;
  }>("/admin/plex/libraries");
  const cachedIntegrations = peekApiCache<
    Record<string, IntegrationDiagnostic>
  >("/status/integrations");

  const [overview, setOverview] = useState<AdminOverview | null>(() => cachedOverview ?? null);
  const [escalations, setEscalations] = useState<AdminEscalation[]>(
    () => cachedEscalations?.escalations ?? [],
  );
  const [escalationFilter, setEscalationFilter] = useState<EscalationFilter>("all");
  const [approvals, setApprovals] = useState<AdminApprovalItem[]>(
    () => cachedApprovals?.approvals ?? [],
  );
  const [approvalsConfigured, setApprovalsConfigured] = useState(
    () => cachedApprovals?.configured ?? true,
  );
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);

  const [downloads, setDownloads] = useState<DownloadTelemetry | null>(
    () => cachedDownloads ?? null,
  );
  const [sessionsData, setSessionsData] = useState<{
    available: boolean;
    sessions: PlaybackSession[];
    server_load: ServerLoad | null;
  } | null>(() => cachedSessions ?? null);

  const [quotas, setQuotas] = useState<AdminQuotaUser[]>(() => cachedQuotas?.users ?? []);
  const [quotasConfigured, setQuotasConfigured] = useState(
    () => cachedQuotas?.configured ?? true,
  );
  const [quotasDegraded, setQuotasDegraded] = useState<Record<string, string>>(
    () => cachedQuotas?.degraded ?? {},
  );

  const [mutations, setMutations] = useState<SharedMutationItem[]>(
    () => cachedMutations?.mutations ?? [],
  );
  const [revertingId, setRevertingId] = useState<number | null>(null);

  const [requests, setRequests] = useState<AdminRequest[]>(() => cachedRequests?.requests ?? []);
  const [users, setUsers] = useState<AdminUser[]>(() => cachedUsers?.users ?? []);
  const [updatingUserId, setUpdatingUserId] = useState<number | null>(null);

  const [integrations, setIntegrations] = useState<
    Record<string, IntegrationDiagnostic>
  >(() => cachedIntegrations ?? {});
  const [testingService, setTestingService] = useState<string | null>(null);
  const [togglingMaintenance, setTogglingMaintenance] = useState<string | null>(null);
  const [resettingBreaker, setResettingBreaker] = useState<string | null>(null);
  const [forceRefreshingIntegrations, setForceRefreshingIntegrations] = useState(false);

  const [loadedTabs, setLoadedTabs] = useState<Set<Tab>>(() => {
    const initial = new Set<Tab>();
    if (cachedEscalations) initial.add("escalations");
    if (cachedApprovals) initial.add("approvals");
    if (cachedDownloads) initial.add("downloads");
    if (cachedSessions) initial.add("streams");
    if (cachedQuotas) initial.add("quotas");
    if (cachedMutations) initial.add("mutations");
    if (cachedRequests) initial.add("requests");
    if (cachedUsers) initial.add("users");
    if (cachedIntegrations) initial.add("integrations");
    return initial;
  });
  const [tabLoading, setTabLoading] = useState(false);
  const [tabErrors, setTabErrors] = useState<Partial<Record<Tab, ResolvedAdminError>>>({});
  const [refreshing, setRefreshing] = useState(false);

  const [replies, setReplies] = useState<Record<number, string>>({});
  const [savingId, setSavingId] = useState<number | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingAdminConfirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Invite & onboarding state
  const [libraries, setLibraries] = useState<PlexLibrarySection[]>(
    () => cachedLibraries?.libraries ?? [],
  );
  const [selectedLibs, setSelectedLibs] = useState<Set<number>>(
    () =>
      new Set(
        (cachedLibraries?.libraries ?? [])
          .filter((lib) => lib.default_selected)
          .map((lib) => lib.id),
      ),
  );
  const [emailConfigured, setEmailConfigured] = useState(
    () => cachedLibraries?.email_configured ?? true,
  );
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

  useEffect(() => {
    return subscribeApiCache<AdminOverview>("/admin/overview", (ov) => {
      if (ov) setOverview(ov);
    });
  }, []);

  const loadOverview = useCallback(async (force = false) => {
    try {
      const ov = await api.adminOverview(force ? { force: true } : undefined);
      setOverview(ov);
    } catch {
      /* Overview bar is supplementary; tab requests surface explicit errors. */
    }
  }, []);

  const tabAbortRef = useRef<AbortController | null>(null);
  const tabReqIdRef = useRef(0);

  const loadTab = useCallback(
    async (targetTab: Tab, force = false) => {
      tabAbortRef.current?.abort();
      const controller = new AbortController();
      tabAbortRef.current = controller;
      const reqId = ++tabReqIdRef.current;
      const opts: GetRequestOptions = force
        ? { force: true, signal: controller.signal }
        : { signal: controller.signal };
      const isStale = () => reqId !== tabReqIdRef.current || controller.signal.aborted;

      setTabLoading(true);
      setTabErrors((prev) => {
        const next = { ...prev };
        delete next[targetTab];
        return next;
      });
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
          setQuotas(q.users ?? []);
          setQuotasDegraded(q.degraded ?? {});
        } else if (targetTab === "mutations") {
          const m = await api.adminSharedMutations(opts);
          if (isStale()) return;
          setMutations(m.mutations ?? []);
        } else if (targetTab === "requests") {
          const r = await api.requestAudit(opts);
          if (isStale()) return;
          setRequests(r.requests);
        } else if (targetTab === "users") {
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
          if (lRes.status === "fulfilled") {
            setLibraries(lRes.value.libraries);
            setEmailConfigured(lRes.value.email_configured);
            setSelectedLibs((prev) =>
              prev.size > 0
                ? prev
                : new Set(
                    lRes.value.libraries
                      .filter((lib) => lib.default_selected)
                      .map((lib) => lib.id),
                  ),
            );
          }
        } else if (targetTab === "integrations") {
          const i = await api.integrations(force, controller.signal);
          if (isStale()) return;
          setIntegrations(i);
        }
        if (isStale()) return;
        setLoadedTabs((prev) => (prev.has(targetTab) ? prev : new Set([...prev, targetTab])));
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
        if (tabAbortRef.current === controller) {
          tabAbortRef.current = null;
        }
        if (reqId === tabReqIdRef.current && !controller.signal.aborted) {
          setTabLoading(false);
        }
      }
    },
    [t],
  );

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    void loadTab(tab);
    return () => {
      tabReqIdRef.current += 1;
      tabAbortRef.current?.abort();
      tabAbortRef.current = null;
    };
  }, [tab, loadTab]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([loadOverview(true), loadTab(tab, true)]);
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
      void loadOverview();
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
      const label = service.charAt(0).toUpperCase() + service.slice(1);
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
      void loadOverview();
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
      const label = service.charAt(0).toUpperCase() + service.slice(1);
      setToast({
        id: `int-maint-${service}-${Date.now()}`,
        type: next ? "info" : "success",
        title: label,
        message: next
          ? t("admin.integrationDiag.maintenanceEnabled", { service: label })
          : t("admin.integrationDiag.maintenanceDisabled", { service: label }),
      });
      void loadOverview();
    } catch (err) {
      const label = service.charAt(0).toUpperCase() + service.slice(1);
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
      const label = service.charAt(0).toUpperCase() + service.slice(1);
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
        setToast({
          id: `int-reset-fail-${service}-${Date.now()}`,
          type: "error",
          title: t("admin.integrationDiag.breakerResetUnreachable", { service: label }),
          message: res.status.error ?? t("admin.unreachable"),
        });
      }
      void loadOverview();
    } catch (err) {
      const label = service.charAt(0).toUpperCase() + service.slice(1);
      setToast({
        id: `int-reset-err-${service}-${Date.now()}`,
        type: "error",
        title: t("admin.integrationDiag.breakerResetError", { service: label }),
        message: resolveAdminErrorMessage(err, t, t("admin.loadError")),
      });
    } finally {
      setResettingBreaker(null);
    }
  };

  const repliesRef = useRef(replies);
  repliesRef.current = replies;

  const handleReplyChange = useCallback((id: number, value: string) => {
    setReplies((prev) => ({ ...prev, [id]: value }));
  }, []);

  const updateEscalation = useCallback(
    async (id: number, status: string) => {
      const replyText = (repliesRef.current[id] ?? "").trim();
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
        if (replyText) {
          setReplies((prev) => {
            const copy = { ...prev };
            delete copy[id];
            return copy;
          });
        }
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
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.escalationUpdateFailed"));
        setToast({
          id: `esc-err-${Date.now()}-${id}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        setSavingId((cur) => (cur === id ? null : cur));
      }
    },
    [t, loadOverview],
  );

  const handleUpdateEscalation = useCallback(
    (id: number, status: string) => {
      void updateEscalation(id, status);
    },
    [updateEscalation],
  );

  const handleApprovalDecision = async (
    item: AdminApprovalItem,
    decision: "approve" | "reject",
    inlineOnError = false,
  ): Promise<boolean> => {
    const notes = (approvalNotes[item.id] ?? "").trim() || undefined;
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
      setApprovalNotes((prev) => {
        const copy = { ...prev };
        delete copy[item.id];
        return copy;
      });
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
  };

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
      ok = await handleApprovalDecision(pendingConfirm.item, "reject", true);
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

  const handleToggleCanRequest = async (target: AdminUser, next: boolean) => {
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
  };

  const toggleLibrary = (id: number) => {
    setSelectedLibs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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

  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: "escalations", label: t("admin.escalations"), count: overview?.open_escalations },
    { key: "approvals", label: t("admin.ops.approvalsTab"), count: overview?.pending_approvals },
    { key: "downloads", label: t("admin.ops.downloadsTab"), count: overview?.stuck_downloads },
    { key: "streams", label: t("status.streams"), count: overview?.active_streams },
    { key: "quotas", label: t("admin.ops.quotasTab") },
    { key: "users", label: t("admin.users") },
    { key: "mutations", label: t("admin.ops.mutationsTab") },
    { key: "requests", label: t("admin.requests") },
    { key: "integrations", label: t("admin.integrations") },
  ];

  const moveTabFocusAndSelect = (targetIndex: number) => {
    const nextTab = tabs[targetIndex];
    if (!nextTab) return;
    selectTab(nextTab.key);
    tabRefs.current[targetIndex]?.focus();
  };

  const handleTabKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (tabs.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveTabFocusAndSelect((index + 1) % tabs.length);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveTabFocusAndSelect((index - 1 + tabs.length) % tabs.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveTabFocusAndSelect(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTabFocusAndSelect(tabs.length - 1);
    }
  };

  const currentTabError = tabErrors[tab];

  return (
    <div className="pb-tabbar">
      <PullToRefresh onRefresh={() => Promise.all([loadOverview(true), loadTab(tab, true)])} />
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
        {overview && (() => {
          const rawDegradedMap = overview.degraded ?? {};
          const degradedMap = Object.fromEntries(
            Object.entries(rawDegradedMap).filter(
              ([key]) => !overview.services?.[key]?.maintenance,
            ),
          );
          const degradedKeys = Object.keys(degradedMap);
          const degradedNames = degradedKeys
            .map((k) => k.charAt(0).toUpperCase() + k.slice(1))
            .join(", ");
          const approvalsDegraded = "pulsarr" in degradedMap;
          const downloadsDegraded =
            "downloads" in degradedMap ||
            "radarr" in degradedMap ||
            "sonarr" in degradedMap ||
            "qbittorrent" in degradedMap;
          const streamsDegraded = "tautulli" in degradedMap;

          return (
            <>
              {degradedKeys.length > 0 && (
                <div
                  role="status"
                  className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-warning/30 bg-warning/[0.11] px-3.5 py-2.5 text-footnote text-warning"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AlertIcon className="h-4 w-4 shrink-0" />
                    <span className="truncate font-medium">
                      {t("admin.degradedBannerTitle", { services: degradedNames })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => selectTab("integrations")}
                    className="hit-44 shrink-0 rounded-full bg-warning/20 px-2.5 py-1 text-caption font-semibold text-warning transition-colors hover:bg-warning/30"
                  >
                    {t("admin.degradedBannerAction")}
                  </button>
                </div>
              )}

              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <button
                  type="button"
                  onClick={() => selectTab("escalations")}
                  className="rounded-[14px] bg-surface px-3 py-2.5 text-left transition-colors hover:bg-surface-2"
                >
                  <span className="block text-caption text-label-2">{t("admin.escalations")}</span>
                  <span
                    className={`mt-0.5 block text-title3 font-bold tabular-nums ${
                      overview.open_escalations > 0 ? "text-warning" : "text-label"
                    }`}
                  >
                    {overview.open_escalations}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => selectTab(approvalsDegraded ? "integrations" : "approvals")}
                  className={`rounded-[14px] bg-surface px-3 py-2.5 text-left transition-colors hover:bg-surface-2 ${
                    approvalsDegraded ? "ring-1 ring-warning/35" : ""
                  }`}
                >
                  <span className="block text-caption text-label-2">{t("admin.ops.approvalsTab")}</span>
                  {approvalsDegraded ? (
                    <span className="mt-1 inline-flex items-center gap-1 text-footnote font-semibold text-warning">
                      <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                      {t("admin.unavailable")}
                    </span>
                  ) : (
                    <span
                      className={`mt-0.5 block text-title3 font-bold tabular-nums ${
                        overview.pending_approvals > 0 ? "text-accent-text" : "text-label"
                      }`}
                    >
                      {overview.pending_approvals}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => selectTab(downloadsDegraded ? "integrations" : "downloads")}
                  className={`rounded-[14px] bg-surface px-3 py-2.5 text-left transition-colors hover:bg-surface-2 ${
                    downloadsDegraded ? "ring-1 ring-warning/35" : ""
                  }`}
                >
                  <span className="block text-caption text-label-2">{t("admin.ops.stuckLabel")}</span>
                  {downloadsDegraded ? (
                    <span className="mt-1 inline-flex items-center gap-1 text-footnote font-semibold text-warning">
                      <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                      {t("admin.unavailable")}
                    </span>
                  ) : (
                    <span
                      className={`mt-0.5 block text-title3 font-bold tabular-nums ${
                        overview.stuck_downloads > 0 ? "text-danger" : "text-label"
                      }`}
                    >
                      {overview.stuck_downloads}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => selectTab(streamsDegraded ? "integrations" : "streams")}
                  className={`rounded-[14px] bg-surface px-3 py-2.5 text-left transition-colors hover:bg-surface-2 ${
                    streamsDegraded ? "ring-1 ring-warning/35" : ""
                  }`}
                >
                  <span className="block text-caption text-label-2">{t("status.streams")}</span>
                  {streamsDegraded ? (
                    <span className="mt-1 inline-flex items-center gap-1 text-footnote font-semibold text-warning">
                      <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                      {t("admin.unavailable")}
                    </span>
                  ) : (
                    <span className="mt-0.5 block text-title3 font-bold tabular-nums text-label">
                      {overview.active_streams}
                    </span>
                  )}
                </button>
              </div>
            </>
          );
        })()}

        <ScrollFadeStrip
          className="mt-4"
          role="tablist"
          aria-label={t("admin.tabsAria")}
        >
          {tabs.map(({ key, label, count }, index) => {
            const selected = tab === key;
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
                className="pill"
              >
                <span>{label}</span>
                {count != null && count > 0 && (
                  <span className={`tabular-nums font-normal ${selected ? "" : "text-label-3"}`}>
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </ScrollFadeStrip>
      </NavBar>

      <div
        role="tabpanel"
        id={`admin-panel-${tab}`}
        aria-labelledby={`admin-tab-${tab}`}
        className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8"
      >
        {tabLoading && !loadedTabs.has(tab) ? (
          CARD_TABS.has(tab) ? <AdminCardSkeleton /> : <RowsSkeleton />
        ) : currentTabError && !loadedTabs.has(tab) ? (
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
            {tab === "escalations" && (
              <div className="space-y-4">
                <div className="flex flex-wrap gap-2">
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
                </div>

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
                        reply={replies[item.id] ?? ""}
                        saving={savingId === item.id}
                        onReplyChange={handleReplyChange}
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
                  approvals.map((item) => {
                    const busy = decidingApprovalId === item.id;
                    const requester = item.username || item.requester || item.user_id || "—";
                    return (
                      <article key={item.id} className="rounded-card bg-surface p-4 sm:p-5">
                        <div className="flex gap-3.5">
                          {item.thumb ? (
                            <img
                              src={item.thumb}
                              alt={item.title}
                              className="h-20 w-14 shrink-0 rounded-lg object-cover ring-1 ring-white/10"
                            />
                          ) : (
                            <span className="flex h-20 w-14 shrink-0 items-center justify-center rounded-lg bg-fill-2 text-label-3">
                              <FilmIcon className="h-6 w-6" />
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <h2 className="text-body font-semibold text-label">{item.title}</h2>
                            <p className="mt-0.5 text-subhead text-label-2">
                              {requester} ·{" "}
                              {item.media_type === "movie"
                                ? t("subtitles.movie")
                                : t("subtitles.show")}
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
                            value={approvalNotes[item.id] ?? ""}
                            onChange={(e) =>
                              setApprovalNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                            }
                            placeholder={t("admin.ops.approvalNotesPlaceholder")}
                            aria-label={t("admin.ops.approvalNotesPlaceholder")}
                            className="field"
                          />
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleApprovalDecision(item, "approve")}
                              aria-label={`${t("admin.ops.approve")} — ${item.title}`}
                              className="btn btn-sm btn-filled gap-1.5"
                            >
                              {busy ? <Spinner className="h-4 w-4" /> : <CheckIcon className="h-4 w-4" />}
                              <span>{t("admin.ops.approve")}</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setConfirmError(null);
                                setPendingConfirm({ kind: "reject_approval", item });
                              }}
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
                  })
                )}
              </div>
            )}

            {tab === "downloads" && (
              <div className="space-y-3">
                {!downloads || !downloads.available || downloads.downloads.length === 0 ? (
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
                    return (
                      <article
                        key={baseKey}
                        className={`rounded-card bg-surface p-4 sm:p-5 ${
                          item.stuck ? "ring-1 ring-inset ring-warning/25" : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <h2 className="truncate text-body font-semibold text-label">
                              {cleanTitle}
                            </h2>
                            <p className="mt-0.5 text-footnote text-label-2">
                              {[
                                item.download_speed_human,
                                item.eta_human !== "unknown" ? item.eta_human : null,
                                item.size_human,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </p>
                          </div>
                          <span className={`tag ${item.stuck ? "tag-amber" : "tag-orange"}`}>
                            {item.stuck ? t("status.stuck.badge") : `${item.progress}%`}
                          </span>
                        </div>

                        <progress
                          className={`hub-progress mt-3 ${
                            item.stuck ? "hub-progress-warn" : ""
                          }`}
                          value={Math.max(0, Math.min(100, item.progress))}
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

                        <div className="mt-3 flex flex-wrap gap-2 border-t border-sep pt-3">
                          {canBlocklistDownload(item) && (
                            <button
                              type="button"
                              disabled={itemBusy}
                              onClick={() => {
                                setConfirmError(null);
                                setPendingConfirm({ kind: "blocklist_download", item, cleanTitle });
                              }}
                              aria-label={`${t("admin.ops.blocklistAndResearch")} — ${cleanTitle}`}
                              className="btn btn-sm btn-destructive gap-1.5"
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
                              className="btn btn-sm btn-tinted gap-1.5"
                            >
                              {resuming && <Spinner className="h-3.5 w-3.5" />}
                              <span>{t("admin.ops.resumeTorrent")}</span>
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {tab === "streams" && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-card bg-surface px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2 text-subhead text-label-2">
                    <span className="font-medium text-label">
                      {t("status.allStreamsTitle")}
                    </span>
                    {sessionsData?.server_load && (
                      <span className="tag tag-gray tabular-nums">
                        {sessionsData.server_load.total_bandwidth_mbps} Mbps ·{" "}
                        {t("status.transcodes")}: {sessionsData.server_load.transcode_count}
                      </span>
                    )}
                  </div>
                  <Link to="/status" className="btn btn-sm btn-gray">
                    {t("account.serverStatus")}
                  </Link>
                </div>

                {!sessionsData?.available ? (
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
                              <span className="tag tag-gray font-semibold text-label">
                                {session.user || t("chat.widgets.unknownUser")}
                              </span>
                              <p className="min-w-0 truncate text-body font-semibold text-label">
                                {session.title || "Plex"}
                              </p>
                            </div>
                            <p className="mt-0.5 truncate text-subhead text-label-2">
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
            )}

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
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void loadTab("quotas", true)}
                        className="rounded-full bg-warning/20 px-2.5 py-1 text-caption font-semibold text-warning transition-colors hover:bg-warning/30"
                      >
                        {t("common.retry")}
                      </button>
                      <button
                        type="button"
                        onClick={() => selectTab("integrations")}
                        className="rounded-full bg-warning/20 px-2.5 py-1 text-caption font-semibold text-warning transition-colors hover:bg-warning/30"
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
                          <div className="flex min-w-0 items-center gap-2">
                            <h2 className="truncate text-body font-semibold text-label">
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
                    <li key={item.id} className="row">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-body text-label">{item.title}</p>
                        <p className="truncate text-footnote text-label-2">
                          {item.user} · {formatDateTime(item.created_at, lang)}
                        </p>
                      </div>
                      <span
                        className={`tag ${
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

                    {libraries.length > 0 && (
                      <div>
                        <p className="mb-2 text-footnote font-medium text-label-2">
                          {t("admin.invite.librariesLabel")}
                        </p>
                        <div className="flex flex-wrap gap-2">
                          {libraries.map((lib) => {
                            const active = selectedLibs.has(lib.id);
                            return (
                              <button
                                key={lib.id}
                                type="button"
                                aria-pressed={active}
                                onClick={() => toggleLibrary(lib.id)}
                                className="pill"
                              >
                                {lib.title}
                              </button>
                            );
                          })}
                        </div>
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
                              : "bg-danger/[0.12] text-danger"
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

                <ul className="group-list">
                  {users.map((item) => (
                    <li key={item.id} className="row flex-wrap justify-between gap-3 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="flex min-w-0 items-center gap-2 text-body text-label">
                          <span className="truncate font-medium">{item.username}</span>
                          {item.role === "admin" && (
                            <span className="tag tag-orange">{t("account.owner")}</span>
                          )}
                        </p>
                        <p className="truncate text-footnote text-label-2">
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
                          disabled={updatingUserId === item.id || item.role === "admin"}
                          onChange={(next) => void handleToggleCanRequest(item, next)}
                          label={`${t("admin.ops.canRequestLabel")} — ${item.username}`}
                        />
                      </div>
                    </li>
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
                      const inMaintenance = Boolean(state.maintenance);
                      const breaker = state.circuit_breaker;
                      const breakerTripped = Boolean(breaker && breaker.state !== "closed");
                      const isTesting = testingService === name;
                      const isToggling = togglingMaintenance === name;
                      const isResetting = resettingBreaker === name;
                      const dotClass = inMaintenance
                        ? "bg-warning"
                        : state.reachable
                          ? "bg-positive"
                          : state.configured
                            ? "bg-danger"
                            : "bg-label-3";

                      return (
                        <li
                          key={name}
                          className="flex flex-col gap-3 px-4 py-3.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                              <p className="truncate text-body font-medium capitalize text-label">
                                {name}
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

                              {state.status_code != null && !state.reachable && !inMaintenance && (
                                <span className="tag tag-red tabular-nums">
                                  {t("admin.integrationDiag.httpStatus", { code: state.status_code })}
                                </span>
                              )}

                              {breaker && breaker.state !== "closed" && (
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

                          {(inMaintenance || state.error_code || state.error) && (() => {
                            const probeErr = resolveProbeError(state, t);
                            return (
                              <div
                                className={`rounded-[10px] border px-3 py-2 text-footnote break-words ${
                                  inMaintenance
                                    ? "border-warning/25 bg-warning/[0.09] text-warning"
                                    : "border-danger/25 bg-danger/[0.09] text-danger"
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
                                  !state.configured ||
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
                                  label={`${t("admin.integrationDiag.maintenance")} — ${name}`}
                                />
                              </div>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })()}
          </div>
        )}
      </div>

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

const EscalationCard = memo(function EscalationCard({
  item,
  lang,
  reply,
  saving,
  onReplyChange,
  onUpdateStatus,
}: {
  item: AdminEscalation;
  lang: "el" | "en";
  reply: string;
  saving: boolean;
  onReplyChange: (id: number, value: string) => void;
  onUpdateStatus: (id: number, status: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <article className="rounded-card bg-surface p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-body font-semibold text-label">{item.user}</p>
          <p className="text-footnote text-label-2">
            {formatDateTime(item.created_at, lang)}
          </p>
        </div>
        <span
          className={`tag ${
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
            onChange={(e) => onReplyChange(item.id, e.target.value)}
            placeholder={t("admin.replyPlaceholder")}
            aria-label={t("admin.replyPlaceholder")}
            className="field resize-none"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => onUpdateStatus(item.id, "resolved")}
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
                onClick={() => onUpdateStatus(item.id, "acknowledged")}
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
