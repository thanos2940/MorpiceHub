import { useEffect, useRef, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";

import type { AdminOverview, AdminSessionsResponse } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  FlameIcon,
  InfoIcon,
  PlayIcon,
} from "../../components/Icons";
import { useLiveAnnouncer } from "../../components/LiveAnnouncer";
import { ProgressBar } from "../../components/Motion";
import { ServiceStatusNotice } from "../../components/ServiceStatusNotice";
import {
  formatIntegrationName,
  resolveArrServiceState,
  resolveTelemetryState,
} from "../../utils/statusMappers";

function StreamsPendingSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-4">
      <div className="rounded-card bg-surface p-4 sm:p-5">
        <div className="flex items-center gap-4">
          <div className="skeleton h-12 w-12 shrink-0 rounded-[14px]" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="skeleton h-3.5 w-24" />
            <div className="skeleton h-5 w-48 max-w-full" />
          </div>
        </div>
        <div className="skeleton mt-3 h-4 w-5/6" />
        <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3.5">
          <div className="skeleton h-7 w-28 rounded-full" />
          <div className="skeleton h-7 w-24 rounded-full" />
          <div className="skeleton h-7 w-28 rounded-full" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="rounded-card bg-surface p-4">
            <div className="skeleton h-3.5 w-16" />
            <div className="skeleton mt-2 h-7 w-14" />
            <div className="skeleton mt-1.5 h-3 w-20" />
          </div>
        ))}
      </div>
    </div>
  );
}

export interface StreamsTabProps {
  overview: AdminOverview | null;
  sessionsData: AdminSessionsResponse | null;
  hasStreamsError: boolean;
  /** Localized reason the last refresh failed, shown in the hero over last-known data. */
  streamsErrorMessage?: string;
  offline?: boolean;
  retrying: boolean;
  onRetry: () => void;
}

export default function StreamsTab({
  overview,
  sessionsData,
  hasStreamsError,
  streamsErrorMessage,
  offline = false,
  retrying,
  onRetry,
}: StreamsTabProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { announce } = useLiveAnnouncer();

  const serverLoad = sessionsData?.server_load ?? null;
  const streamsUnreachable = Boolean(hasStreamsError) && !sessionsData;
  const telemetryState = sessionsData?.maintenance
    ? "maintenance"
    : resolveTelemetryState(serverLoad, streamsUnreachable);
  // A failed refresh over last-known data must not leave a green hero behind:
  // the hero is the single place this tab reports that it cannot see the server.
  const refreshFailed = Boolean(hasStreamsError) && Boolean(sessionsData);
  const heroState =
    offline && !sessionsData
      ? "unreachable"
      : refreshFailed && telemetryState !== "maintenance"
        ? offline
          ? "unreachable"
          : "error"
        : telemetryState;
  const isMaintenance = telemetryState === "maintenance";
  const heroIsAlert =
    !isMaintenance &&
    (heroState === "unreachable" || heroState === "error" || heroState === "offline");
  const isDegraded = !isMaintenance && heroState === "degraded";
  const isUnconfigured = !isMaintenance && heroState === "unconfigured";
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
    heroState === "unreachable"
      ? t("status.pillUnreachable")
      : isMaintenance
        ? t("status.pillMaintenance")
        : heroState === "unconfigured"
          ? t("status.telemetryUnconfiguredPill")
          : heroState === "error"
            ? t("status.telemetryErrorPill")
            : heroState === "offline"
              ? t("status.pillOffline")
              : isDegraded
                ? t("status.pillBusy")
                : t("status.pillOnline");
  const heroTitle =
    heroState === "unreachable"
      ? t("status.hubUnreachable")
      : isMaintenance
        ? t("status.serverMaintenance")
        : heroState === "unconfigured"
          ? t("status.telemetryUnconfiguredTitle")
          : heroState === "error"
            ? t("status.telemetryErrorTitle")
            : heroState === "offline"
              ? t("status.serverUnavailable")
              : isDegraded
                ? t("status.serverDegraded")
                : t("status.serverOperational");
  const heroSubtext =
    heroState === "unreachable"
      ? t("status.hubUnreachableSub")
      : isMaintenance
        ? t("status.maintenanceSub")
        : heroState === "unconfigured"
          ? t("status.telemetryUnconfiguredSub")
          : heroState === "error"
            ? ((refreshFailed && streamsErrorMessage) || t("status.telemetryErrorSub"))
            : heroState === "offline"
              ? t("status.unavailable")
              : isDegraded
                ? `${loadLabel} · ${t("status.transcodesCount", { count: serverLoad?.transcode_count ?? 0 })}`
                : t("status.serverOperationalSub");

  // With nothing loaded and nothing failed there is no verdict to show yet.
  const isPending = !sessionsData && !hasStreamsError && !offline;

  // Polls re-render this card constantly, so only a change of state is spoken.
  // Outages speak through the hero's own role="alert".
  const announcedStateRef = useRef<string | null>(null);
  useEffect(() => {
    if (isPending) return;
    const previous = announcedStateRef.current;
    announcedStateRef.current = heroState;
    if (previous === null || previous === heroState || heroIsAlert) return;
    announce(`${heroPillLabel}. ${heroTitle}`, "polite");
  }, [announce, heroIsAlert, heroPillLabel, heroState, heroTitle, isPending]);

  const disks = Array.isArray(overview?.disks)
    ? overview.disks
    : Array.isArray(serverLoad?.disks)
      ? serverLoad.disks
      : [];
  const rawArrHealth = overview?.arr_health ?? serverLoad?.arr_health;
  const arrHealth = {
    radarr: Array.isArray(rawArrHealth?.radarr) ? rawArrHealth.radarr : [],
    sonarr: Array.isArray(rawArrHealth?.sonarr) ? rawArrHealth.sonarr : [],
    degraded: rawArrHealth?.degraded,
    status: rawArrHealth?.status,
  };
  const arrWarnings = [
    ...arrHealth.radarr.map((w) => ({ service: "Radarr", ...w })),
    ...arrHealth.sonarr.map((w) => ({ service: "Sonarr", ...w })),
  ];
  const serviceEntries = Object.entries(overview?.services ?? {});
  const arrServices = (["radarr", "sonarr"] as const).map((key) => ({
    key,
    name: formatIntegrationName(key),
    state: resolveArrServiceState(arrHealth, key, overview?.services),
    warningCount: arrHealth[key].length,
    errorDetail: arrHealth.degraded?.[key]?.trim() || undefined,
  }));
  const arrErrors = arrServices.filter((s) => s.state === "error");
  const allArrUnconfigured = arrServices.every((s) => s.state === "unconfigured");
  const sessions = Array.isArray(sessionsData?.sessions) ? sessionsData.sessions : [];
  // Once the hero says why streams cannot be shown, a second card under it
  // could only repeat or contradict it. Known sessions stay visible.
  const heroExplainsStreams =
    (heroIsAlert || isMaintenance || isUnconfigured) &&
    sessions.length === 0;

  if (isPending) return <StreamsPendingSkeleton label={t("common.loading")} />;

  return (
    <div className="space-y-4">
      {/* Server Health Summary */}
      <div
        className="dot-field-corner relative overflow-hidden rounded-card bg-surface p-4 sm:p-5"
        style={
          {
            "--dot-field-color":
              tone === "red"
                ? "var(--color-danger)"
                : tone === "amber"
                  ? "var(--color-warning)"
                  : tone === "gray"
                    ? "var(--color-label-3)"
                    : "var(--color-positive)",
          } as CSSProperties
        }
      >
        <div className="relative z-[1] flex items-center gap-4">
          <span className={`icon-tile h-12 w-12 rounded-[14px] ${toneTile}`}>
            {isUnconfigured ? (
              <InfoIcon className="h-6 w-6 [stroke-width:2]" />
            ) : heroIsAlert || isDegraded || isMaintenance ? (
              <AlertIcon className="h-6 w-6 [stroke-width:2]" />
            ) : (
              <CheckIcon className="h-6 w-6 [stroke-width:2.6]" />
            )}
          </span>
          {/* Only the verdict is a live region, never the counts and chips around
              it. The key remounts it so entering an outage is always spoken. */}
          <div
            key={heroIsAlert ? "alert" : "status"}
            role={heroIsAlert ? "alert" : "status"}
            aria-live={heroIsAlert ? undefined : "off"}
            className="min-w-0 flex-1"
          >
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

        <p className="relative z-[1] mt-3 text-subhead text-label-2">{heroSubtext}</p>

        {(heroIsAlert || isMaintenance) && (
          <div className="relative z-[1] mt-4">
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              className="btn btn-sm btn-gray"
            >
              {t("common.retry")}
            </button>
          </div>
        )}

        {serviceEntries.length > 0 && heroState !== "unreachable" && (
          <div className="relative z-[1] mt-4 flex flex-wrap gap-2 border-t border-sep pt-3.5">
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
                  className={`tag min-h-7 gap-1.5 px-2.5 ${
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
                  <ProgressBar
                    toneClass={
                      disk.low
                        ? "hub-progress-danger"
                        : pct >= 85
                          ? "hub-progress-warn"
                          : "hub-progress-ok"
                    }
                    value={pct}
                    max={100}
                    ariaLabel={t("status.diskUsageAria", { path: disk.path, pct })}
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
                      {t("status.arrHealthErrorFallback")}
                    </p>
                    {err.errorDetail && (
                      <p className="mt-1 break-words font-mono text-caption text-label-2">
                        {err.errorDetail}
                      </p>
                    )}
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
      {!heroExplainsStreams && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="section-title pb-0">{t("status.allStreamsTitle")}</h2>
              {sessions.length > 0 && (
                <span className="tag tag-orange shrink-0 gap-1.5 tabular-nums">
                  {!offline && !refreshFailed && (
                    <span aria-hidden="true" className="dot-live h-1.5 w-1.5 rounded-full bg-current" />
                  )}
                  {sessions.length}
                </span>
              )}
            </div>
            <Link to="/guides/playback-quality" className="btn btn-plain text-subhead">
              {t("status.qualityGuide")}
            </Link>
          </div>

          {sessionsData?.maintenance ? (
            <ServiceStatusNotice
              kind="maintenance"
              variant="empty"
              framed
              title={t("admin.ops.streamsMaintenanceTitle")}
              message={t("admin.ops.streamsMaintenanceBlurb")}
              onRetry={onRetry}
              retrying={retrying}
            />
          ) : !sessionsData?.available ? (
            <ServiceStatusNotice
              kind="degraded"
              variant="empty"
              framed
              title={t("status.unavailable")}
              message={t("admin.ops.streamsUnavailableBlurb")}
              onRetry={onRetry}
              retrying={retrying}
            />
          ) : sessions.length === 0 ? (
            <EmptyState
              framed
              icon={<PlayIcon className="h-7 w-7" />}
              title={t("status.noActiveStreams")}
              blurb={t("admin.ops.noActiveStreamsBlurb")}
            />
          ) : (
            sessions.map((session) => {
              const isDirect = !session.diagnosis?.is_transcoding;
              const mbps = session.bandwidth_kbps
                ? `${(session.bandwidth_kbps / 1000).toFixed(1)} Mbps`
                : null;
              return (
                <article
                  key={session.session_key}
                  className={`card-interactive rounded-card bg-surface p-4 sm:p-5 ${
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
                  <ProgressBar
                    className="mt-3"
                    active
                    toneClass={isDirect ? "hub-progress-ok" : "hub-progress-warn"}
                    value={Math.max(0, Math.min(100, session.progress_percent))}
                    max={100}
                    ariaLabel={t("status.watchedPercent", { percent: session.progress_percent })}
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
    <div className="card-interactive min-w-0 rounded-card bg-surface p-4">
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
