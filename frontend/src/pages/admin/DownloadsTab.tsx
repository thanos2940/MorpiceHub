import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { DownloadTelemetry } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { DownloadIcon, Spinner } from "../../components/Icons";
import { ProgressBar } from "../../components/Motion";
import { ServiceStatusNotice } from "../../components/ServiceStatusNotice";
import { SnapshotFreshnessNotice } from "../../components/SnapshotFreshnessNotice";
import { useStuckCopy } from "../../components/StuckNotice";
import type { ToastData } from "../../components/Toast";
import {
  canBlocklistDownload,
  canResumeDownload,
  getDownloadItemKey,
  useDownloadRemediation,
} from "../../hooks/useDownloadRemediation";
import { getCleanMediaTitle } from "../../utils/media";
import { formatIntegrationName } from "../../utils/maintenanceDegraded";
import { getAdminDownloadDisplay } from "./downloadDisplay";
import type { PendingAdminConfirm } from "./types";

export interface DownloadsTabProps {
  downloads: DownloadTelemetry | null;
  lang: "el" | "en";
  offline?: boolean;
  snapshotSavedAt?: number | null;
  onRequestConfirm: (confirm: PendingAdminConfirm) => void;
  onToast: (toast: ToastData | null) => void;
  onRefreshDownloads: () => Promise<void>;
}

export default function DownloadsTab({
  downloads,
  lang,
  offline = false,
  snapshotSavedAt = null,
  onRequestConfirm,
  onToast,
  onRefreshDownloads,
}: DownloadsTabProps) {
  const { t } = useTranslation();
  const getStuckCopy = useStuckCopy();

  const {
    remediate: handleDownloadAction,
    isActionBusy: isDownloadActionBusy,
    isItemBusy: isDownloadItemBusy,
  } = useDownloadRemediation({
    onToast,
    onRefresh: onRefreshDownloads,
  });

  const [retrying, setRetrying] = useState(false);

  const handleRetryDownloads = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRefreshDownloads();
    } finally {
      setRetrying(false);
    }
  };

  const downloadsDegradedServices = Object.keys(downloads?.degraded ?? {})
    .map(formatIntegrationName)
    .join(", ");

  return (
    <div className="space-y-3">
      {downloads?.maintenance ? (
        <ServiceStatusNotice
          kind="maintenance"
          variant="empty"
          framed
          title={t("status.downloadsMaintenanceTitle")}
          message={t("status.downloadsMaintenance")}
          onRetry={() => void handleRetryDownloads()}
          retrying={retrying}
        />
      ) : downloads && !downloads.available ? (
        <ServiceStatusNotice
          kind="degraded"
          variant="empty"
          framed
          title={t("status.downloadsUnavailableTitle")}
          message={
            downloadsDegradedServices
              ? t("status.downloadsUnavailableServices", { services: downloadsDegradedServices })
              : t("status.downloadsUnavailable")
          }
          onRetry={() => void handleRetryDownloads()}
          retrying={retrying}
        />
      ) : !downloads || downloads.downloads.length === 0 ? (
        <EmptyState
          framed
          icon={<DownloadIcon className="h-7 w-7" />}
          title={t("status.noDownloads")}
          blurb={t("admin.ops.noDownloadsBlurb")}
        />
      ) : (
        <>
          {offline && <SnapshotFreshnessNotice savedAt={snapshotSavedAt} />}
          {downloads.downloads.map((item) => {
          const cleanTitle = getCleanMediaTitle(item);
          const baseKey = getDownloadItemKey(item);
          const blocklisting = isDownloadActionBusy(item, "blocklist_and_research");
          const resuming = isDownloadActionBusy(item, "resume_torrent");
          const itemBusy = isDownloadItemBusy(item);
          const { pct, metadataLine, badgeClass, badgeLabel, isImporting } = getAdminDownloadDisplay(
            item,
            lang,
            t,
            { offline },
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

              <ProgressBar
                className="mt-3"
                toneClass={item.stuck ? "hub-progress-warn" : isImporting ? "hub-progress-info" : ""}
                value={pct}
                max={100}
                ariaLabel={t("chat.widgets.progressLabel", { title: cleanTitle })}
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
                <div className="mt-3 flex flex-col gap-3 border-t border-sep pt-3 sm:flex-row sm:flex-wrap">
                  {offline && (
                    <p className="w-full text-footnote text-label-2">{t("requests.offlineAction")}</p>
                  )}
                  {canBlocklistDownload(item) && (
                    <button
                      type="button"
                      disabled={itemBusy || offline}
                      onClick={() => {
                        onRequestConfirm({
                          kind: "blocklist_download",
                          item,
                          cleanTitle,
                          onConfirm: (onError) =>
                            handleDownloadAction(item, "blocklist_and_research", {
                              onError,
                            }),
                        });
                      }}
                      aria-label={`${t("admin.ops.blocklistAndResearch")} — ${cleanTitle}`}
                      className="btn btn-destructive w-full justify-center gap-1.5 sm:w-auto"
                    >
                      {blocklisting && <Spinner className="h-3.5 w-3.5" />}
                      <span>{t("admin.ops.blocklistAndResearch")}</span>
                    </button>
                  )}
                  {canResumeDownload(item) && (
                    <button
                      type="button"
                      disabled={itemBusy || offline}
                      onClick={() => void handleDownloadAction(item, "resume_torrent")}
                      aria-label={`${t("admin.ops.resumeTorrent")} — ${cleanTitle}`}
                      className="btn btn-tinted w-full justify-center gap-1.5 sm:w-auto"
                    >
                      {resuming && <Spinner className="h-3.5 w-3.5" />}
                      <span>{t("admin.ops.resumeTorrent")}</span>
                    </button>
                  )}
                </div>
              )}
            </article>
          );
        })}
        </>
      )}
    </div>
  );
}
