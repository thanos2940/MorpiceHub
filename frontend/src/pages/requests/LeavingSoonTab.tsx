import { memo, useCallback, useId, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { LeavingSoonItem } from "../../api";
import {
  ClockIcon,
  ExternalLinkIcon,
  HeartIcon,
  PlayIcon,
  Spinner,
} from "../../components/Icons";
import { EmptyState } from "../../components/EmptyState";
import { Poster } from "../../components/Poster";
import { ServiceStatusNotice, resolveStatusBanner } from "../../components/ServiceStatusNotice";
import { LeavingSoonCardSkeleton } from "../../components/MediaSkeletons";
import { SnapshotFreshnessNotice } from "../../components/SnapshotFreshnessNotice";
import { findNeighborCard, useTransitionFocus } from "../../hooks/useTransitionFocus";

export interface LeavingSoonTabProps {
  loading: boolean;
  items: LeavingSoonItem[];
  loadFailed: boolean;
  /** Localized names of the services in maintenance, or null when none are. */
  maintenanceServices: string | null;
  /** Localized names of degraded services (excluding maintenance), or null when none are. */
  degradedServices?: string | null;
  hasDegraded: boolean;
  retrying?: boolean;
  rescuingIds: Record<string, boolean>;
  offline?: boolean;
  snapshotSavedAt?: number | null;
  onRetry: () => void;
  /** Resolves to whether the title was kept and left the list. */
  onRescue: (item: LeavingSoonItem) => Promise<boolean>;
  onShowAll: () => void;
}

const LeavingSoonCard = memo(function LeavingSoonCard({
  item,
  rescuing,
  offline = false,
  onRescue,
}: {
  item: LeavingSoonItem;
  rescuing: boolean;
  offline?: boolean;
  onRescue: (item: LeavingSoonItem, button: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  const offlineHintId = useId();
  const offlineHint = offline ? t("requests.offlineAction") : undefined;
  const countdown =
    item.days_left <= 0
      ? t("requests.daysLeftToday")
      : item.days_left === 1
        ? t("requests.daysLeftOne")
        : t("requests.daysLeft", { days: item.days_left });
  const urgent = item.days_left <= 3;

  return (
    <article
      tabIndex={-1}
      className="flex flex-col rounded-card bg-surface p-4 transition-colors duration-200 hover:bg-surface-2"
    >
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

      <div className="mt-3 space-y-2 border-t border-sep pt-3">
        {offline && (
          <p id={offlineHintId} className="text-footnote text-label-2">
            {t("requests.offlineAction")}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={rescuing || offline}
            title={offlineHint}
            aria-describedby={offline ? offlineHintId : undefined}
            onClick={(event) => onRescue(item, event.currentTarget)}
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
      </div>
    </article>
  );
});

export default function LeavingSoonTab({
  loading,
  items,
  loadFailed,
  maintenanceServices,
  degradedServices = null,
  hasDegraded,
  retrying = false,
  rescuingIds,
  offline = false,
  snapshotSavedAt = null,
  onRetry,
  onRescue,
  onShowAll,
}: LeavingSoonTabProps) {
  const { t } = useTranslation();
  const showAllRef = useRef<HTMLButtonElement>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();

  const handleRescue = useCallback(
    async (item: LeavingSoonItem, button: HTMLElement) => {
      const neighbor = findNeighborCard(button);
      const kept = await onRescue(item);
      captureTrigger(button);
      scheduleFocus(kept ? [neighbor, showAllRef] : button);
    },
    [captureTrigger, onRescue, scheduleFocus],
  );

  if (loading && items.length === 0) {
    return <LeavingSoonCardSkeleton />;
  }

  if (items.length > 0) {
    const leavingBanner = !offline
      ? resolveStatusBanner({
          hasError: loadFailed,
          errorMessage: t("requests.leavingLoadFailed"),
          hasMaintenance: maintenanceServices !== null,
          hasDegraded,
          maintenanceServices,
          degradedServices,
          maintenanceMessage:
            maintenanceServices !== null
              ? t("requests.statusBanner.maintenance", { services: maintenanceServices })
              : null,
          maintenanceSubmessage: t("requests.statusBanner.leavingMetadataMaintenanceSub"),
          degradedMessage: degradedServices
            ? t("requests.statusBanner.degraded", { services: degradedServices })
            : t("requests.statusBanner.leavingDegraded"),
          degradedSubmessage: t("requests.statusBanner.leavingMetadataDegradedSub"),
          mixedMessage:
            maintenanceServices !== null
              ? degradedServices
                ? t("requests.statusBanner.mixed", {
                    maintenance: maintenanceServices,
                    degraded: degradedServices,
                  })
                : t("requests.statusBanner.leavingMixed", { maintenance: maintenanceServices })
              : null,
          mixedSubmessage: t("requests.statusBanner.leavingMetadataDegradedSub"),
        })
      : null;

    return (
      <div className="space-y-4">
        {offline && <SnapshotFreshnessNotice savedAt={snapshotSavedAt} />}
        {leavingBanner && (
          <ServiceStatusNotice
            kind={leavingBanner.kind}
            variant="banner"
            message={leavingBanner.message}
            submessage={leavingBanner.submessage}
            retrying={retrying}
            onRetry={onRetry}
          />
        )}
        <p className="text-subhead text-label-2">{t("requests.leavingSoonBlurb")}</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {items.map((item) => {
            const key = `${item.collection_id}:${item.media_server_id}`;
            return (
              <LeavingSoonCard
                key={key}
                item={item}
                rescuing={Boolean(rescuingIds[key])}
                offline={offline}
                onRescue={handleRescue}
              />
            );
          })}
        </div>
      </div>
    );
  }

  if (offline) {
    return (
      <EmptyState
        icon={<ClockIcon className="h-7 w-7" />}
        title={t("requests.leavingOfflineTitle")}
        blurb={t("requests.leavingOfflineBlurb")}
        action={
          <button
            ref={showAllRef}
            type="button"
            onClick={onShowAll}
            className="btn btn-gray"
          >
            {t("requests.tabs.all")}
          </button>
        }
      />
    );
  }

  if (!loadFailed && maintenanceServices !== null) {
    return (
      <ServiceStatusNotice
        kind="maintenance"
        variant="empty"
        framed={false}
        title={t("requests.leavingMaintenanceTitle")}
        message={t("requests.leavingMaintenanceWarning", { services: maintenanceServices })}
        onRetry={onRetry}
        retrying={retrying}
        secondaryAction={
          <button ref={showAllRef} type="button" onClick={onShowAll} className="btn btn-plain">
            {t("requests.tabs.all")}
          </button>
        }
      />
    );
  }

  if (loadFailed || hasDegraded) {
    return (
      <ServiceStatusNotice
        kind={loadFailed ? "error" : "degraded"}
        variant="empty"
        framed={false}
        title={loadFailed ? t("requests.leavingLoadFailed") : t("requests.leavingDegradedTitle")}
        message={
          loadFailed ? t("requests.leavingLoadFailedBlurb") : t("requests.leavingDegradedWarning")
        }
        onRetry={onRetry}
        retrying={retrying}
        secondaryAction={
          <button ref={showAllRef} type="button" onClick={onShowAll} className="btn btn-plain">
            {t("requests.tabs.all")}
          </button>
        }
      />
    );
  }

  return (
    <EmptyState
      icon={<ClockIcon className="h-7 w-7" />}
      title={t("requests.leavingEmpty")}
      blurb={t("requests.leavingEmptyBlurb")}
      action={
        <button
          ref={showAllRef}
          type="button"
          onClick={onShowAll}
          className="btn btn-gray"
        >
          {t("requests.tabs.all")}
        </button>
      }
    />
  );
}
