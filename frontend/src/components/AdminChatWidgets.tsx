import { memo, useState } from "react";
import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../api";
import { formatShortDate } from "../utils/dateFormat";
import {
  mergeEscalationState,
  type ResolvedEscalationState,
} from "../utils/chatWidgets";
import {
  localizePlaybackState,
  resolvePlaybackReasons,
} from "../utils/widgetI18n";
import {
  filterDegradedForMaintenance,
  formatDegradedSourceName,
  formatIntegrationName,
} from "../utils/statusMappers";
import {
  BellIcon,
  CheckIcon,
  ServerIcon,
  ShieldIcon,
  TvIcon,
  UserIcon,
  XIcon,
} from "./Icons";
import { ChatActionButton } from "./ChatBusyContext";
import { ProgressBar } from "./Motion";
import { Poster } from "./Poster";
import { QuotaMeterRow } from "./QuotaMeterRow";

export type AdminSessionsData = Extract<ChatWidget, { kind: "admin_sessions" }>;
export type AdminHealthData = Extract<ChatWidget, { kind: "admin_health" }>;
export type AdminApprovalsData = Extract<ChatWidget, { kind: "admin_approvals" }>;
export type AdminEscalationsData = Extract<ChatWidget, { kind: "admin_escalations" }>;
export type AdminQuotasData = Extract<ChatWidget, { kind: "admin_quotas" }>;

export type AdminChatWidgetData =
  | AdminSessionsData
  | AdminHealthData
  | AdminApprovalsData
  | AdminEscalationsData
  | AdminQuotasData;

export const AdminChatWidget = memo(function AdminChatWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  resolvedEscalations,
  disabled = false,
}: {
  widget: AdminChatWidgetData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
  switch (widget.kind) {
    case "admin_sessions":
      return (
        <AdminSessionsWidget
          widget={widget}
          onActionPrompt={onActionPrompt}
          disabled={disabled}
        />
      );
    case "admin_health":
      return <AdminHealthWidget widget={widget} />;
    case "admin_approvals":
      return (
        <AdminApprovalsWidget
          widget={widget}
          onActionPrompt={onActionPrompt}
          resolvedApprovalIds={resolvedApprovalIds}
          disabled={disabled}
        />
      );
    case "admin_escalations":
      return (
        <AdminEscalationsWidget
          widget={widget}
          onActionPrompt={onActionPrompt}
          resolvedEscalations={resolvedEscalations}
          disabled={disabled}
        />
      );
    case "admin_quotas":
      return <AdminQuotasWidget widget={widget} />;
    default:
      return null;
  }
});

export default AdminChatWidget;

export function AdminSessionsWidget({
  widget,
  onActionPrompt,
  disabled = false,
}: {
  widget: AdminSessionsData;
  onActionPrompt?: (prompt: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const sessions = widget.sessions ?? [];
  const load = widget.server_load;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <TvIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {t("chat.widgets.adminSessionsTitle", { defaultValue: "Live server streams" })}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="tag tag-gray tabular-nums">
            {t("chat.widgets.streamCount", {
              count: sessions.length,
              defaultValue: `${sessions.length} stream(s)`,
            })}
          </span>
          {load && load.transcode_count > 0 && (
            <span className="tag tag-amber tabular-nums">
              {t("chat.widgets.transcodingCount", {
                count: load.transcode_count,
                defaultValue: `${load.transcode_count} transcoding`,
              })}
            </span>
          )}
          {load && load.total_bandwidth_mbps > 0 && (
            <span className="tag tag-gray font-mono tabular-nums">
              {load.total_bandwidth_mbps} Mbps
            </span>
          )}
        </div>
      </div>

      {sessions.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noActiveStreams", { defaultValue: "No one is watching right now." })}
        </p>
      ) : (
        <ul className="mt-3 space-y-2.5">
          {sessions.map((session, idx) => {
            const diag = session.diagnosis;
            const pct = Math.max(0, Math.min(100, Number(session.progress_percent || 0)));
            const resLine =
              session.source_resolution && session.stream_resolution && diag?.is_transcoding
                ? `${session.source_resolution} → ${session.stream_resolution}`
                : session.stream_resolution || session.source_resolution || null;
            const bwMbps =
              session.bandwidth_kbps > 0
                ? `${(session.bandwidth_kbps / 1000).toFixed(1)} Mbps`
                : null;
            const userName = session.user || t("chat.widgets.unknownUser", { defaultValue: "User" });
            const streamTitle = session.title || "Plex";
            const pillTone =
              diag?.severity === "problem"
                ? "tag-red"
                : diag?.is_transcoding
                  ? "tag-amber"
                  : "tag-green";
            const stateLabel = localizePlaybackState(session.state, t);
            const displayReasons = resolvePlaybackReasons(diag?.reason_codes, diag?.reasons, t);

            return (
              <li
                key={session.session_key || `${userName}-${idx}`}
                className="rounded-[14px] bg-surface-2 p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="truncate text-subhead font-semibold text-label" title={streamTitle}>
                      {userName} · {streamTitle}
                    </p>
                    <p className="mt-0.5 truncate text-footnote text-label-2">
                      {[session.player || session.product, stateLabel, bwMbps]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <span className={`tag tag-wrap ${pillTone}`}>
                    {diag?.is_transcoding
                      ? t("chat.widgets.transcoding")
                      : t("chat.widgets.directPlay")}
                  </span>
                </div>

                <div className="mt-2 flex items-center gap-2.5">
                  <ProgressBar
                    className="flex-1"
                    toneClass={diag?.severity === "problem" ? "hub-progress-danger" : diag?.is_transcoding ? "hub-progress-warn" : "hub-progress-ok"}
                    value={pct}
                    max={100}
                    ariaLabel={`${userName} — ${streamTitle} (${Math.round(pct)}%)`}
                  />
                  <span className="shrink-0 text-footnote font-semibold tabular-nums text-label-2">
                    {Math.round(pct)}%
                  </span>
                </div>

                {(resLine || diag?.transcode_speed != null) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-footnote text-label-2">
                    {resLine && <span className="tag tag-gray font-mono">{resLine}</span>}
                    {diag?.transcode_speed != null && (
                      <span className="tabular-nums">
                        {t("chat.widgets.speedLabel", { speed: diag.transcode_speed })}
                      </span>
                    )}
                  </div>
                )}

                {displayReasons.length > 0 && (
                  <ul className="mt-2 list-disc space-y-0.5 pl-4 text-footnote text-label-2">
                    {displayReasons.map((r, rIdx) => (
                      <li key={`${r}-${rIdx}`}>{r}</li>
                    ))}
                  </ul>
                )}

                {onActionPrompt && (
                  <div className="mt-2.5 flex justify-end">
                    <ChatActionButton
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.askAboutStreamPrompt", {
                            user: userName,
                            title: streamTitle,
                            defaultValue: `Diagnose the active stream for ${userName} watching ${streamTitle}.`,
                          }),
                        )
                      }
                      aria-label={`${t("chat.widgets.askAboutStream", { defaultValue: "Diagnose stream" })} — ${userName} (${streamTitle})`}
                      className="btn btn-sm btn-tinted"
                    >
                      {t("chat.widgets.askAboutStream", { defaultValue: "Diagnose stream" })}
                    </ChatActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AdminHealthWidget({ widget }: { widget: AdminHealthData }) {
  const { t } = useTranslation();
  const services = Object.entries(widget.services ?? {});
  const disks = widget.disks ?? [];
  const radarrWarnings = widget.arr_health?.radarr ?? [];
  const sonarrWarnings = widget.arr_health?.sonarr ?? [];
  const counts = widget.counts;
  const degradedMap = filterDegradedForMaintenance(
    {
      ...(widget.arr_health?.degraded ?? {}),
      ...(widget.degraded ?? {}),
    },
    widget.services,
  );
  const degradedKeys = Object.keys(degradedMap);
  const degradedNames = degradedKeys
    .map((k) => formatDegradedSourceName(k, t))
    .filter(Boolean)
    .join(", ");

  const configuredServices = services.filter(([, info]) => info.configured);
  const maintenanceServices = configuredServices.filter(([, info]) => Boolean(info.maintenance));
  const unreachableServices = configuredServices.filter(([, info]) => !info.maintenance && !info.reachable);
  const hasLowDisk = disks.some((disk) => Boolean(disk.low));
  const hasDegraded = degradedKeys.length > 0;
  const hasAlerts = radarrWarnings.length > 0 || sonarrWarnings.length > 0;
  const headerTileTone =
    unreachableServices.length > 0 || hasLowDisk
      ? "tile-red"
      : hasAlerts || hasDegraded || maintenanceServices.length > 0
        ? "tile-amber"
        : "tile-green";

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className={`icon-tile ${headerTileTone}`}>
            <ServerIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {t("chat.widgets.adminHealthTitle", { defaultValue: "Server health" })}
          </h2>
        </div>
        {counts && (
          <div className="flex flex-wrap gap-1.5">
            {(counts.open_escalations ?? 0) > 0 && (
              <span className="tag tag-amber tabular-nums">
                {t("chat.widgets.openEscalationsCount", {
                  count: counts.open_escalations ?? 0,
                  defaultValue: `${counts.open_escalations} open report(s)`,
                })}
              </span>
            )}
            {(counts.pending_approvals ?? 0) > 0 && (
              <span className="tag tag-orange tabular-nums">
                {t("chat.widgets.pendingApprovalsCount", {
                  count: counts.pending_approvals ?? 0,
                  defaultValue: `${counts.pending_approvals} pending approval(s)`,
                })}
              </span>
            )}
            {(counts.stuck_downloads ?? 0) > 0 && (
              <span className="tag tag-red tabular-nums">
                {t("chat.widgets.stuckDownloadsCount", {
                  count: counts.stuck_downloads ?? 0,
                  defaultValue: `${counts.stuck_downloads} stuck download(s)`,
                })}
              </span>
            )}
          </div>
        )}
      </div>

      {services.length > 0 && (
        <div className="mt-3.5">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.servicesLabel", { defaultValue: "Services" })}
          </p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {services.map(([name, info]) => {
              const tone = !info.configured
                ? "tag-gray"
                : info.maintenance
                  ? "tag-amber"
                  : info.reachable
                    ? "tag-green"
                    : "tag-red";
              const label = !info.configured
                ? t("chat.widgets.serviceUnconfigured", { defaultValue: "Not configured" })
                : info.maintenance
                  ? t("chat.widgets.serviceMaintenance", { defaultValue: "Maintenance" })
                  : info.reachable
                    ? t("chat.widgets.serviceOnline", { defaultValue: "Online" })
                    : t("chat.widgets.serviceOffline", { defaultValue: "Unreachable" });
              return (
                <li key={name}>
                  <span className={`tag ${tone}`}>
                    <span>{formatIntegrationName(name)}</span>
                    <span className="font-normal">· {label}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {disks.length > 0 && (
        <div className="mt-3.5 space-y-2.5 rounded-[14px] bg-surface-2 p-3">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.disksLabel", { defaultValue: "Storage" })}
          </p>
          {disks.map((disk) => {
            const total = Math.max(disk.total_gb || 0, 1);
            const used = Math.min(Math.max(disk.used_gb || 0, 0), total);
            const pct = Math.round((used / total) * 100);
            return (
              <div key={disk.path} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-footnote">
                  <span className="min-w-0 truncate font-mono font-semibold text-label" title={disk.path}>
                    {disk.path}
                  </span>
                  <span className={`shrink-0 tabular-nums ${disk.low ? "text-danger" : "text-label-2"}`}>
                    {t("chat.widgets.diskFreeOfTotal", {
                      free: disk.free_gb,
                      total: disk.total_gb,
                      defaultValue: `${disk.free_gb} GB free of ${disk.total_gb} GB`,
                    })}{" "}
                    ({pct}%)
                  </span>
                </div>
                <ProgressBar
                  toneClass={disk.low ? "hub-progress-danger" : pct >= 85 ? "hub-progress-warn" : "hub-progress-ok"}
                  value={used}
                  max={total}
                  ariaLabel={t("chat.widgets.diskUsageLabel", {
                    path: disk.path,
                    defaultValue: `Disk usage for ${disk.path}`,
                  })}
                />
              </div>
            );
          })}
        </div>
      )}

      {hasDegraded && (
        <div
          role="alert"
          className="mt-3.5 rounded-[14px] bg-warning/[0.12] p-3 text-footnote font-medium text-warning ring-1 ring-inset ring-warning/25"
        >
          {t("admin.degradedBannerTitle", { services: degradedNames })}
        </div>
      )}

      {hasAlerts ? (
        <div className="mt-3.5 space-y-1.5 rounded-[14px] bg-warning/[0.12] p-3 ring-1 ring-inset ring-warning/25">
          <p className="text-footnote font-semibold text-warning">
            {t("chat.widgets.arrHealthLabel", { defaultValue: "Radarr & Sonarr alerts" })}
          </p>
          <ul className="space-y-1 text-footnote text-label-2">
            {radarrWarnings.map((item, idx) => (
              <li key={`rad-${idx}`}>
                <span className="font-semibold text-label">Radarr:</span> {item.message}
              </li>
            ))}
            {sonarrWarnings.map((item, idx) => (
              <li key={`son-${idx}`}>
                <span className="font-semibold text-label">Sonarr:</span> {item.message}
              </li>
            ))}
          </ul>
        </div>
      ) : !hasDegraded ? (
        unreachableServices.length > 0 ? (
          <p className="mt-3 text-footnote text-danger">
            {t("chat.widgets.servicesUnreachableCount", {
              count: unreachableServices.length,
              defaultValue:
                unreachableServices.length === 1
                  ? "{{count}} configured service is unreachable."
                  : "{{count}} configured services are unreachable.",
            })}
          </p>
        ) : maintenanceServices.length > 0 ? (
          <p className="mt-3 text-footnote text-warning">
            {t("chat.widgets.servicesMaintenanceCount", {
              count: maintenanceServices.length,
              defaultValue:
                maintenanceServices.length === 1
                  ? "{{count}} service is in maintenance."
                  : "{{count}} services are in maintenance.",
            })}
          </p>
        ) : configuredServices.length > 0 && !hasLowDisk ? (
          <p className="mt-3 text-footnote text-positive">
            {t("chat.widgets.allServicesHealthy", {
              defaultValue: "All configured services are reachable.",
            })}
          </p>
        ) : null
      ) : null}
    </section>
  );
}

export function AdminApprovalsWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  disabled = false,
}: {
  widget: AdminApprovalsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const items = widget.items ?? [];
  const [announcement, setAnnouncement] = useState("");

  const handleDecision = (
    item: AdminApprovalsData["items"][number],
    decision: "approve" | "reject",
  ) => {
    if (!onActionPrompt) return;
    const promptKey =
      decision === "approve" ? "chat.widgets.approvePrompt" : "chat.widgets.rejectPrompt";
    const actionLabel =
      decision === "approve"
        ? t("chat.widgets.approve", { defaultValue: "Approve" })
        : t("chat.widgets.reject", { defaultValue: "Reject" });
    setAnnouncement(
      t("chat.widgets.approvalActionSent", {
        action: actionLabel,
        title: item.title,
        defaultValue: `Prepared ${actionLabel} for ${item.title}.`,
      }),
    );
    onActionPrompt(
      t(promptKey, {
        id: item.id,
        title: item.title,
        defaultValue:
          decision === "approve"
            ? `Approve Pulsarr request ${item.id} for "${item.title}".`
            : `Reject Pulsarr request ${item.id} for "${item.title}".`,
      }),
    );
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-amber">
            <ShieldIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {t("chat.widgets.adminApprovalsTitle", { defaultValue: "Pending approvals" })}
          </h2>
        </div>
        <span className="tag tag-amber tabular-nums">{items.length}</span>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={announcement ? "mt-2.5 text-footnote text-positive" : "sr-only"}
      >
        {announcement}
      </p>

      {widget.configured === false ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.approvalsNotConfigured", {
            defaultValue: "Pulsarr is not configured on this server.",
          })}
        </p>
      ) : items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noPendingApprovals", {
            defaultValue: "No pending approvals right now.",
          })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item, idx) => {
            const itemKey = item.id || `${item.title}-${idx}`;
            const requester = item.username || item.requester;
            const isResolved = Boolean(
              item.id != null && resolvedApprovalIds?.has(String(item.id)),
            );
            const approveText = t("chat.widgets.approve", { defaultValue: "Approve" });
            const rejectText = t("chat.widgets.reject", { defaultValue: "Reject" });

            return (
              <li key={itemKey} className="px-3.5 py-3">
                <div className="flex items-start gap-3">
                  <Poster
                    src={item.thumb}
                    alt={item.title}
                    className="h-14 w-10 rounded-md"
                    iconClassName="h-5 w-5"
                  />

                  <div className="min-w-0 flex-1">
                    <p className="truncate text-subhead font-semibold text-label" title={item.title}>
                      {item.title}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="tag tag-gray">
                        {item.media_type === "movie"
                          ? t("chat.widgets.movie")
                          : t("chat.widgets.show")}
                      </span>
                      {requester && <span className="text-footnote text-label-2">{requester}</span>}
                      {item.reason && <span className="tag tag-amber">{item.reason}</span>}
                      {isResolved && (
                        <span className="tag tag-green">
                          {t("chat.widgets.approvalResolved", { defaultValue: "Handled" })}
                        </span>
                      )}
                    </div>
                    {item.notes && (
                      <p className="mt-1 text-footnote text-label-3">{item.notes}</p>
                    )}
                  </div>
                </div>

                {onActionPrompt && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <ChatActionButton
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "approve")}
                      aria-label={`${approveText} — ${item.title}`}
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{approveText}</span>
                    </ChatActionButton>
                    <ChatActionButton
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "reject")}
                      aria-label={`${rejectText} — ${item.title}`}
                      className="btn min-h-[44px] btn-destructive-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                      <span>{rejectText}</span>
                    </ChatActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AdminEscalationsWidget({
  widget,
  onActionPrompt,
  resolvedEscalations,
  disabled = false,
}: {
  widget: AdminEscalationsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const items = widget.items ?? [];

  const statusTagClass = (status: string) => {
    const s = status.toLowerCase();
    if (s === "resolved") return "tag-green";
    if (s === "acknowledged") return "tag-blue";
    return "tag-amber";
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-violet">
            <BellIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {t("chat.widgets.adminEscalationsTitle", { defaultValue: "User escalations" })}
          </h2>
        </div>
        <span className="tag bg-violet/[0.16] text-violet tabular-nums">{items.length}</span>
      </div>

      {items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noEscalations", { defaultValue: "No user escalations found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item) => {
            const { status: effectiveStatus, adminReply, isResolved } = mergeEscalationState(
              item,
              resolvedEscalations,
            );
            const createdText = formatShortDate(item.created_at, lang);
            const statusLabel = t(`chat.widgets.escalationStatus.${effectiveStatus.toLowerCase()}`, {
              defaultValue: effectiveStatus,
            });
            return (
              <li key={item.id} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-caption text-label-3">#{item.id}</span>
                    <span className="truncate text-subhead font-semibold text-label">
                      {item.user}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {createdText && <span className="text-caption text-label-3">{createdText}</span>}
                    <span className={`tag ${statusTagClass(effectiveStatus)}`}>{statusLabel}</span>
                  </div>
                </div>

                <p className="mt-1.5 text-footnote text-label-2">{item.summary}</p>

                {adminReply && (
                  <p className="mt-1.5 rounded-lg bg-fill px-2.5 py-1.5 text-caption text-label-2">
                    {adminReply}
                  </p>
                )}

                {onActionPrompt && !isResolved && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <ChatActionButton
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.replyEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Draft a reply to escalation #${item.id} from ${item.user}.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <span>{t("chat.widgets.replyEscalation", { defaultValue: "Reply" })}</span>
                    </ChatActionButton>
                    <ChatActionButton
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.resolveEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Resolve escalation #${item.id} from ${item.user} and notify them.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{t("chat.widgets.resolveEscalation", { defaultValue: "Resolve" })}</span>
                    </ChatActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AdminQuotasWidget({ widget }: { widget: AdminQuotasData }) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const users = widget.users ?? [];

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <UserIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {t("chat.widgets.adminQuotasTitle", { defaultValue: "User request quotas" })}
          </h2>
        </div>
        <span className="tag tag-blue tabular-nums">{users.length}</span>
      </div>

      {!widget.configured ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.quotasNotConfigured", {
            defaultValue: "Pulsarr is not configured on this server.",
          })}
        </p>
      ) : users.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noQuotaUsers", { defaultValue: "No users found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {users.map((entry, idx) => {
            const movieMeter = entry.quota?.movie ?? null;
            const showMeter = entry.quota?.show ?? null;
            const heldMovies = Number(entry.pending_held?.movie ?? movieMeter?.pending_held ?? 0);
            const heldShows = Number(entry.pending_held?.show ?? showMeter?.pending_held ?? 0);
            const totalHeld = heldMovies + heldShows;
            const hasMeters = Boolean(movieMeter || showMeter);

            return (
              <li key={entry.user_id ?? `${entry.username}-${idx}`} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate text-subhead font-semibold text-label">
                    {entry.username}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {entry.can_request === false && (
                      <span className="tag tag-red">
                        {t("chat.widgets.requestsDisabled", { defaultValue: "Requests off" })}
                      </span>
                    )}
                    {totalHeld > 0 && (
                      <span className="tag tag-amber tabular-nums">
                        {t("chat.widgets.heldRequestsCount", {
                          count: totalHeld,
                          defaultValue: `${totalHeld} held`,
                        })}
                      </span>
                    )}
                  </div>
                </div>

                {hasMeters ? (
                  <div className="mt-2.5 space-y-2.5">
                    {movieMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.moviesQuota")}
                        meter={movieMeter}
                        lang={lang}
                      />
                    )}
                    {showMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.showsQuota")}
                        meter={showMeter}
                        lang={lang}
                      />
                    )}
                  </div>
                ) : (
                  <p className="mt-1.5 text-footnote text-label-3">
                    {t("chat.widgets.noQuotaLimit", {
                      defaultValue: "No request limit configured.",
                    })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
