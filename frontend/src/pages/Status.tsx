import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";

import {
  api,
  isAbortError,
  peekApiCache,
  subscribeApiCache,
  type AdminOverview,
  type DownloadItem,
  type DownloadTelemetry,
  type PlaybackSession,
  type ServerLoad,
} from "../api";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  DownloadIcon,
  FlameIcon,
  InfoIcon,
  PlayIcon,
  RefreshIcon,
  Spinner,
  TvIcon,
} from "../components/Icons";
import { BarButton, NavBar } from "../components/NavBar";
import { PullToRefresh } from "../components/PullToRefresh";
import { StatusGridSkeleton } from "../components/Skeleton";
import { StuckBadge, useStuckCopy } from "../components/StuckNotice";
import { Toast, type ToastData } from "../components/Toast";
import {
  canBlocklistDownload,
  canResumeDownload,
  getDownloadItemKey,
  useDownloadRemediation,
} from "../hooks/useDownloadRemediation";
import { usePolling } from "../hooks/usePolling";
import { getCleanMediaTitle, humanTimeLeft } from "../utils/media";
import {
  formatIntegrationName,
  localizeDownloadState,
  localizeSessionState,
  resolveArrServiceState,
  resolveTelemetryState,
} from "../utils/statusMappers";

const POLL_INTERVAL = 10_000;
const IDLE_POLL_INTERVAL = 45_000;

export default function StatusPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();

  const cachedStatus = peekApiCache<ServerLoad>("/status");
  const cachedOverview = peekApiCache<AdminOverview>("/admin/overview");
  const cachedDownloads = peekApiCache<DownloadTelemetry>("/admin/downloads");

  const [overview, setOverview] = useState<AdminOverview | null>(() => cachedOverview ?? null);
  const [load, setLoad] = useState<ServerLoad | null>(() => cachedStatus ?? null);
  const [sessions, setSessions] = useState<PlaybackSession[]>(
    () => cachedStatus?.sessions ?? [],
  );
  const [downloads, setDownloads] = useState<DownloadTelemetry | null>(
    () => cachedDownloads ?? null,
  );
  const [integrations, setIntegrations] = useState<
    Record<string, { configured: boolean; reachable: boolean; maintenance?: boolean }>
  >(() => cachedOverview?.services ?? {});
  const [loading, setLoading] = useState(
    () => !(cachedStatus || cachedOverview || cachedDownloads),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  // Other pages (and the tab-bar badge) refresh these same endpoints; follow
  // their writes so this page never shows older data than the cache holds.
  useEffect(() => {
    const unsubs = [
      subscribeApiCache<ServerLoad>("/status", (data) => {
        if (!data) return;
        setLoad(data);
        setSessions(data.sessions ?? []);
        setLoading(false);
      }),
      subscribeApiCache<AdminOverview>("/admin/overview", (data) => {
        if (!data) return;
        setOverview(data);
        setIntegrations(data.services ?? {});
        setLoading(false);
      }),
      subscribeApiCache<DownloadTelemetry>("/admin/downloads", (data) => {
        if (!data) return;
        setDownloads(data);
        setLoading(false);
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, []);

  const poll = useCallback(async (forceOrSignal?: boolean | AbortSignal) => {
    const force = forceOrSignal === true;
    const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
    const opts = force || signal ? { force, signal } : undefined;
    const [statusRes, overviewRes, dlRes] = await Promise.allSettled([
      api.serverStatus(opts),
      api.adminOverview(opts),
      api.adminDownloads(opts),
    ]);

    if (signal?.aborted) return;

    const nonAbortResults = [statusRes, overviewRes, dlRes].filter(
      (r) => !(r.status === "rejected" && isAbortError(r.reason)),
    );
    if (nonAbortResults.length === 0) return;

    setUnreachable(
      nonAbortResults.every((r) => r.status === "rejected"),
    );

    if (statusRes.status === "fulfilled") {
      setLoad(statusRes.value);
      setSessions(statusRes.value.sessions ?? []);
    }
    if (overviewRes.status === "fulfilled") {
      setOverview(overviewRes.value);
      setIntegrations(overviewRes.value.services ?? {});
    }
    if (dlRes.status === "fulfilled") {
      setDownloads(dlRes.value);
    }
    setLoading(false);
  }, []);

  usePolling(poll, {
    activeMs: POLL_INTERVAL,
    idleMs: IDLE_POLL_INTERVAL,
    isActive:
      sessions.length > 0 ||
      (downloads?.downloads.length ?? 0) > 0 ||
      (load?.stream_count ?? 0) > 0,
  });

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await poll(true);
    } finally {
      setRefreshing(false);
    }
  };

  const { remediate: handleRemediate, isActionBusy } = useDownloadRemediation({
    onToast: setToast,
    onRefresh: () => poll(),
  });

  const loadLabel =
    load?.load === "heavy"
      ? t("status.loadHeavy")
      : load?.load === "moderate"
        ? t("status.loadModerate")
        : t("status.loadLight");

  const loadTone =
    load?.load === "heavy"
      ? "text-danger"
      : load?.load === "moderate"
        ? "text-warning"
        : "text-positive";

  const isMaintenance = !unreachable && Boolean(load?.maintenance);
  const telemetryState = resolveTelemetryState(load, unreachable);
  const heroIsAlert =
    !isMaintenance &&
    (telemetryState === "unreachable" ||
      telemetryState === "error" ||
      telemetryState === "offline");
  const isDegraded = !isMaintenance && telemetryState === "degraded";
  const isUnconfigured = !isMaintenance && telemetryState === "unconfigured";

  const stuckDownloads = (downloads?.downloads ?? []).filter((d) => d.stuck);
  const disks = overview?.disks ?? load?.disks ?? [];
  const arrHealth = overview?.arr_health ?? load?.arr_health ?? { radarr: [], sonarr: [] };
  const arrWarnings = [
    ...arrHealth.radarr.map((w) => ({ service: "Radarr", ...w })),
    ...arrHealth.sonarr.map((w) => ({ service: "Sonarr", ...w })),
  ];
  const downloadsDegradedEntries = Object.entries(downloads?.degraded ?? {});
  const downloadsDegradedServices = downloadsDegradedEntries
    .map(([svc]) => formatIntegrationName(svc))
    .join(", ");
  const arrServices = (["radarr", "sonarr"] as const).map((key) => {
    const state = resolveArrServiceState(arrHealth, key, integrations);
    const warningCount = arrHealth[key]?.length ?? 0;
    const errorDetail = arrHealth.degraded?.[key];
    return {
      key,
      name: formatIntegrationName(key),
      state,
      warningCount,
      errorDetail,
    };
  });
  const arrErrors = arrServices.filter((s) => s.state === "error");
  const allArrUnconfigured = arrServices.every((s) => s.state === "unconfigured");

  const integrationEntries = Object.entries(integrations);
  const configuredIntegrationsCount = integrationEntries.filter(([, s]) => s.configured).length;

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
                ? `${loadLabel} · ${t("status.transcodesCount", { count: load?.transcode_count ?? 0 })}`
                : t("status.serverOperationalSub");

  return (
    <div className="pb-tabbar">
      <PullToRefresh onRefresh={() => poll(true)} />
      <NavBar
        title={t("status.opsTitle")}
        large
        back={{ label: t("nav.account"), onClick: () => navigate("/account"), desktop: false }}
        trailing={
          <BarButton label={t("requests.refresh")} onClick={() => void handleManualRefresh()}>
            <RefreshIcon className={`h-5 w-5 ${refreshing ? "animate-spin text-accent-text" : ""}`} />
          </BarButton>
        }
      >
        <p className="mt-1 text-subhead text-label-2">{t("status.opsSubtitle")}</p>
      </NavBar>

      {loading ? (
        <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
          <StatusGridSkeleton />
        </div>
      ) : (
      <div className="mx-auto w-full max-w-3xl space-y-8 px-5 sm:px-6 lg:px-8">
        {/* 1. Owner Server Health Summary + Expanded Live Metrics */}
        <section className="space-y-4">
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

            {overview && (
              <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-0 border-t border-sep pt-1.5">
                <Link
                  to="/admin?tab=escalations"
                  className="inline-flex min-h-[44px] min-w-[44px] items-center rounded-full"
                >
                  <span
                    className={`tag h-7 px-3 ${
                      overview.open_escalations > 0 ? "tag-amber" : "tag-gray"
                    }`}
                  >
                    {t("admin.ops.openEscalationsChip", { count: overview.open_escalations })}
                  </span>
                </Link>
                <Link
                  to="/admin?tab=approvals"
                  className="inline-flex min-h-[44px] min-w-[44px] items-center rounded-full"
                >
                  <span
                    className={`tag h-7 px-3 ${
                      overview.pending_approvals > 0 ? "tag-orange" : "tag-gray"
                    }`}
                  >
                    {t("admin.ops.pendingApprovalsChip", { count: overview.pending_approvals })}
                  </span>
                </Link>
                <span
                  className={`tag my-2 h-7 px-3 ${
                    overview.stuck_downloads > 0 ? "tag-red" : "tag-gray"
                  }`}
                >
                  {t("admin.ops.stuckDownloadsChip", { count: overview.stuck_downloads })}
                </span>
              </div>
            )}
          </div>

          {!load?.available ? (
            load?.maintenance ? (
              <div className="flex gap-3 rounded-[16px] bg-warning/[0.1] p-4">
                <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                <p className="text-subhead text-label">{t("status.maintenanceSub")}</p>
              </div>
            ) : null
          ) : (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <StatCard
                label={t("status.streams")}
                value={String(load.stream_count)}
                subtext={
                  load.direct_play_count > 0
                    ? t("status.directPlayCount", { count: load.direct_play_count })
                    : undefined
                }
              />
              <StatCard
                label={t("status.transcodes")}
                value={String(load.transcode_count)}
                tone={load.transcode_count > 2 ? "text-warning" : undefined}
                subtext={
                  load.transcode_count > 0 ? t("status.activeTranscoding") : t("status.gpuIdle")
                }
              />
              <StatCard
                label={t("status.bandwidth")}
                value={`${load.total_bandwidth_mbps}`}
                unit="Mbps"
                subtext={t("status.throughput")}
              />
              <StatCard
                label={t("status.load")}
                value={loadLabel}
                tone={loadTone}
                subtext={
                  load.buffering_count > 0
                    ? `${load.buffering_count} ${t("status.buffering")}`
                    : t("status.normalOps")
                }
              />
            </div>
          )}

          {/* Services, Storage, and Arr Health — always expanded for owner */}
          {integrationEntries.length > 0 && (
            <div className="rounded-card bg-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-subhead font-semibold text-label">{t("status.servicesTitle")}</h3>
                <span className="text-footnote tabular-nums text-label-2">
                  {t("status.servicesConfiguredCount", {
                    configured: configuredIntegrationsCount,
                    total: integrationEntries.length,
                  })}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {integrationEntries.map(([name, state]) => {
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
                      className={`tag h-8 gap-1.5 px-3 text-footnote ${
                        !state.configured
                          ? "tag-gray"
                          : state.maintenance
                            ? "tag-amber"
                            : state.reachable
                              ? "tag-green"
                              : "tag-red"
                      }`}
                    >
                      {!state.configured ? (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full bg-current opacity-60"
                        />
                      ) : state.maintenance ? (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full bg-current"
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
            </div>
          )}

          {disks.length > 0 && (
            <div className="rounded-card bg-surface p-4 sm:p-5">
              <h3 className="text-subhead font-semibold text-label">{t("status.disksTitle")}</h3>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {disks.map((disk) => {
                  const pct =
                    disk.total_gb > 0
                      ? Math.min(100, Math.max(0, Math.round((disk.used_gb / disk.total_gb) * 100)))
                      : 0;
                  return (
                    <div key={disk.path} className="space-y-1.5 rounded-[14px] bg-surface-2 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 break-all font-mono text-subhead font-semibold text-label">
                          {disk.path}
                        </span>
                        <span className={`tag tag-wrap ${disk.low ? "tag-red" : "tag-gray"} tabular-nums`}>
                          {t("status.diskFree", { free: disk.free_gb, total: disk.total_gb })}
                        </span>
                      </div>
                      <progress
                        className={`hub-progress ${
                          disk.low ? "hub-progress-danger" : pct >= 85 ? "hub-progress-warn" : "hub-progress-ok"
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

          <div className="rounded-card bg-surface p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-subhead font-semibold text-label">{t("status.arrHealthTitle")}</h3>
              <div className="flex flex-wrap items-center gap-2">
                {arrServices.map(({ key, name, state, warningCount }) => {
                  const stateLabel =
                    state === "warnings"
                      ? t("status.arrServiceState.warnings", { count: warningCount })
                      : t(`status.arrServiceState.${state}`);
                  const tagTone =
                    state === "healthy"
                      ? "tag-green"
                      : state === "warnings"
                        ? "tag-amber"
                        : state === "error"
                          ? "tag-red"
                          : "tag-gray";
                  return (
                    <span key={key} className={`tag tag-wrap ${tagTone}`}>
                      {state === "healthy" ? (
                        <CheckIcon className="h-3.5 w-3.5 shrink-0 [stroke-width:2.5]" />
                      ) : state === "warnings" || state === "error" ? (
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
        </section>

        {/* 2. All Active User Streams */}
        <section>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="section-title pb-0">{t("status.allStreamsTitle")}</h2>
              {sessions.length > 0 && <span className="tag tag-orange shrink-0">{sessions.length}</span>}
            </div>
            <Link to="/guides/playback-quality" className="btn btn-plain text-subhead">
              {t("status.qualityGuide")}
            </Link>
          </div>

          {sessions.length === 0 ? (
            <div className="rounded-card bg-surface px-5 py-8 text-center">
              <p className="text-body text-label">{t("status.noActiveStreams")}</p>
              <p className="mt-1 text-subhead text-label-2">{t("status.noActiveStreamsSub")}</p>
            </div>
          ) : (
            <div className="space-y-3">
              {sessions.map((session) => (
                <SessionCard
                  key={session.session_key}
                  session={session}
                  onAsk={() =>
                    navigate("/", {
                      state: {
                        attachedStream: session,
                        prompt: session.diagnosis.is_transcoding
                          ? t("status.askAboutAdminTranscodePrompt", {
                              user: session.user || t("chat.widgets.unknownUser"),
                              title: session.title || "Plex",
                            })
                          : t("status.askAboutAdminStreamPrompt", {
                              user: session.user || t("chat.widgets.unknownUser"),
                              title: session.title || "Plex",
                            }),
                      },
                    })
                  }
                />
              ))}
            </div>
          )}
        </section>

        {/* 3. Server Downloads + Owner Remediation Actions */}
        <section>
          <div className="flex items-center gap-2 pb-1">
            <h2 className="section-title pb-0">{t("status.downloadsTitle")}</h2>
            {downloads && downloads.active_count > 0 && (
              <span className="tag tag-orange">{downloads.active_count}</span>
            )}
            {stuckDownloads.length > 0 && (
              <span className="tag tag-amber">
                {t("admin.ops.stuckCountTag", { count: stuckDownloads.length })}
              </span>
            )}
          </div>
          <p className="px-1 pb-3 text-subhead text-label-2">{t("status.opsDownloadsSubtitle")}</p>

          {downloads && !downloads.available ? (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-card border border-warning/25 bg-warning/[0.1] px-4 py-4 text-subhead text-label"
            >
              <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              <p className="min-w-0 flex-1">
                {downloadsDegradedEntries.length > 0
                  ? t("status.downloadsUnavailableServices", {
                      services: downloadsDegradedServices,
                    })
                  : t("status.downloadsUnavailable")}
              </p>
            </div>
          ) : !downloads || downloads.downloads.length === 0 ? (
            downloadsDegradedEntries.length > 0 ? (
              <div
                role="alert"
                className="flex items-start gap-3 rounded-card border border-warning/25 bg-warning/[0.1] px-4 py-4 text-subhead text-label"
              >
                <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                <p className="min-w-0 flex-1">
                  {t("status.downloadsPartialWarning", {
                    services: downloadsDegradedServices,
                  })}
                </p>
              </div>
            ) : (
              <div className="rounded-card bg-surface px-5 py-8 text-center text-body text-label-2">
                {t("status.noDownloads")}
              </div>
            )
          ) : (
            <div className="space-y-3">
              {downloadsDegradedEntries.length > 0 && (
                <div
                  role="alert"
                  className="flex items-start gap-3 rounded-[14px] border border-warning/25 bg-warning/[0.1] px-4 py-3 text-footnote text-label"
                >
                  <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <p className="min-w-0 flex-1">
                    {t("status.downloadsPartialWarning", {
                      services: downloadsDegradedServices,
                    })}
                  </p>
                </div>
              )}
              <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                {downloads.downloads.map((item) => {
                  const cleanName = getCleanMediaTitle(item);
                  const baseKey = getDownloadItemKey(item);
                  return (
                    <AdminDownloadCard
                      key={baseKey}
                      download={item}
                      lang={lang}
                      blocklisting={isActionBusy(item, "blocklist_and_research")}
                      resuming={isActionBusy(item, "resume_torrent")}
                      onBlocklist={() => void handleRemediate(item, "blocklist_and_research")}
                      onResume={() => void handleRemediate(item, "resume_torrent")}
                      onAsk={() =>
                        navigate("/", {
                          state: {
                            prompt: item.stuck
                              ? t("status.askDownloadStuckPrompt", { title: cleanName })
                              : t("status.askDownloadStatusPrompt", { title: cleanName }),
                          },
                        })
                      }
                    />
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>
      )}

      <Toast toast={toast} showDiagnostics onClose={() => setToast(null)} />
    </div>
  );
}

function StatCard({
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
      <p
        className={`mt-1 flex flex-wrap items-baseline gap-x-1 text-[min(calc(28px*var(--dt,1)),28px)] font-bold leading-[1.21] tracking-[-0.024em] tabular-nums sm:text-title1 ${tone ?? "text-label"}`}
      >
        <span className="min-w-0 max-w-full">{value}</span>
        {unit && (
          <span className="whitespace-nowrap text-[min(calc(15px*var(--dt,1)),18px)] font-medium leading-[1.333] text-label-2 sm:text-subhead">
            {unit}
          </span>
        )}
      </p>
      {subtext && (
        <p className="mt-0.5 line-clamp-2 break-words text-footnote text-label-3">{subtext}</p>
      )}
    </div>
  );
}

function SessionCard({
  session,
  onAsk,
}: {
  session: PlaybackSession;
  onAsk: () => void;
}) {
  const { t } = useTranslation();
  const { diagnosis } = session;
  const isDirect = !diagnosis.is_transcoding;
  const mbps = session.bandwidth_kbps ? `${(session.bandwidth_kbps / 1000).toFixed(1)} Mbps` : null;

  return (
    <article
      className={`rounded-card bg-surface p-4 sm:p-5 ${
        isDirect ? "" : "ring-1 ring-inset ring-warning/25"
      }`}
    >
      <div className="flex items-start gap-3.5">
        <span
          className={`icon-tile h-10 w-10 rounded-[11px] ${
            isDirect ? "tile-green" : "tile-amber"
          }`}
        >
          <PlayIcon className="h-5 w-5 fill-current [stroke-width:1.5]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {session.user && (
              <span className="tag tag-gray tag-wrap min-w-0 [overflow-wrap:anywhere] font-semibold text-label">
                {session.user}
              </span>
            )}
            <p className="min-w-0 line-clamp-2 break-words text-body font-semibold text-label">
              {session.title || "Plex"}
            </p>
          </div>
          <p className="mt-0.5 break-words text-subhead text-label-2">
            {[
              session.player,
              session.product,
              session.location?.toUpperCase(),
              mbps,
            ]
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
                {session.stream_resolution && session.stream_resolution !== session.source_resolution
                  ? ` → ${session.stream_resolution}`
                  : ""}
              </span>
            )}
          </div>
          {diagnosis.reasons.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-footnote text-label-2">
              {diagnosis.reasons.map((reason) => (
                <li key={reason}>• {reason}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between text-footnote text-label-2">
          <span>{t("status.watchedPercent", { percent: session.progress_percent })}</span>
          <span>{localizeSessionState(session.state, t)}</span>
        </div>
        <progress
          className={`hub-progress mt-1.5 ${isDirect ? "hub-progress-ok" : "hub-progress-warn"}`}
          value={Math.max(0, Math.min(100, session.progress_percent))}
          max={100}
          aria-label={t("status.watchedPercent", { percent: session.progress_percent })}
        />
      </div>

      <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3.5">
        {!isDirect && (
          <Link to="/guides/playback-quality" className="btn btn-sm btn-filled">
            <TvIcon className="h-4 w-4" />
            <span>{t("status.fixInTv")}</span>
          </Link>
        )}
        <button type="button" onClick={onAsk} className="btn btn-sm btn-gray">
          <ChatIcon className="h-4 w-4" />
          <span>{t("status.askAboutIt")}</span>
        </button>
      </div>
    </article>
  );
}

function AdminDownloadCard({
  download,
  lang,
  blocklisting,
  resuming,
  onBlocklist,
  onResume,
  onAsk,
}: {
  download: DownloadItem;
  lang: "el" | "en";
  blocklisting: boolean;
  resuming: boolean;
  onBlocklist: () => void;
  onResume: () => void;
  onAsk: () => void;
}) {
  const { t } = useTranslation();
  const getStuckCopy = useStuckCopy();

  const isStuck = Boolean(download.stuck);
  const isDownloading = !isStuck && download.state === "downloading";
  const isDone = download.state === "completed" || download.state === "seeding";
  const isError = download.state === "error";

  const stateTag = isDownloading
    ? "tag-orange"
    : isDone
      ? "tag-green"
      : isError
        ? "tag-red"
        : "tag-amber";

  const stateLabel = localizeDownloadState(download.state, t);

  const timeLeft = humanTimeLeft(download.eta, lang);
  const cleanTitle = getCleanMediaTitle(download);
  const stuckCopy = isStuck ? getStuckCopy(download.stuck_reason, download.stuck_message) : null;
  const blocklistEligible = canBlocklistDownload(download);
  const resumeEligible = canResumeDownload(download);

  return (
    <article
      className={`rounded-card bg-surface p-4 sm:p-5 ${
        isStuck ? "ring-1 ring-inset ring-warning/25" : ""
      }`}
    >
      <div className="flex items-start gap-3.5">
        <span
          className={`icon-tile h-10 w-10 rounded-[11px] ${
            isStuck ? "tile-amber" : isDone ? "tile-green" : "tile-blue"
          }`}
        >
          {isStuck ? (
            <AlertIcon className="h-5 w-5 [stroke-width:2]" />
          ) : (
            <DownloadIcon className="h-5 w-5 [stroke-width:2]" />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 break-words text-body font-semibold text-label" title={cleanTitle}>
            {cleanTitle}
          </p>
          <p className="mt-0.5 break-words text-subhead text-label-2">
            {[
              download.download_speed_human && download.download_speed > 0
                ? download.download_speed_human
                : null,
              timeLeft ? t("now.timeLeft", { time: timeLeft }) : null,
              download.size_human || null,
            ]
              .filter(Boolean)
              .join(" · ") || t("status.progress")}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {isStuck ? <StuckBadge /> : <span className={`tag ${stateTag}`}>{stateLabel}</span>}
            {download.media_type && (
              <span className="tag tag-gray">
                {download.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show")}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="mt-4">
        <div className="flex justify-end text-footnote font-semibold tabular-nums text-label">
          {download.progress}%
        </div>
        <progress
          className={`hub-progress mt-1 ${
            isStuck ? "hub-progress-warn" : isDone ? "hub-progress-ok" : ""
          }`}
          value={Math.max(0, Math.min(100, download.progress))}
          max={100}
          aria-label={t("chat.widgets.progressLabel", { title: cleanTitle })}
        />
      </div>

      {(stuckCopy || download.stuck_detail) && (
        <div className="mt-3 space-y-1.5 rounded-[12px] bg-warning/[0.08] p-3 text-footnote">
          {stuckCopy && (
            <>
              <p className="font-semibold text-label">{stuckCopy.title}</p>
              <p className="text-label-2">{stuckCopy.blurb}</p>
            </>
          )}
          {download.stuck_detail && (
            <p className="break-all font-mono text-label-3">{download.stuck_detail}</p>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3">
        {(isStuck || blocklistEligible) && blocklistEligible && (
          <button
            type="button"
            disabled={blocklisting || resuming}
            onClick={onBlocklist}
            aria-label={`${t("admin.ops.blocklistAndResearch")} — ${cleanTitle}`}
            className="btn btn-sm btn-filled gap-1.5"
          >
            {blocklisting && <Spinner className="h-3.5 w-3.5" />}
            <span>{t("admin.ops.blocklistAndResearch")}</span>
          </button>
        )}
        {resumeEligible && (
          <button
            type="button"
            disabled={resuming || blocklisting}
            onClick={onResume}
            aria-label={`${t("admin.ops.resumeTorrent")} — ${cleanTitle}`}
            className="btn btn-sm btn-tinted gap-1.5"
          >
            {resuming && <Spinner className="h-3.5 w-3.5" />}
            <span>{t("admin.ops.resumeTorrent")}</span>
          </button>
        )}
        <button type="button" onClick={onAsk} className="btn btn-sm btn-gray gap-1.5">
          <ChatIcon className="h-4 w-4" />
          <span>{t("status.askAboutIt")}</span>
        </button>
      </div>
    </article>
  );
}
