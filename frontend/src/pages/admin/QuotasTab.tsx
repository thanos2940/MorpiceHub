import { useTranslation } from "react-i18next";

import type { AdminQuotaUser, QuotaMeter } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, InfoIcon, SlidersIcon } from "../../components/Icons";
import { QuotaMeterRow } from "../../components/QuotaMeterRow";
import type { Tab } from "./types";

export interface QuotasTabProps {
  quotas: AdminQuotaUser[];
  quotasConfigured: boolean;
  quotasMaintenance?: boolean;
  quotasDegraded: Record<string, string>;
  onRetry: () => void;
  onSelectTab: (next: Tab) => void;
}

export default function QuotasTab({
  quotas,
  quotasConfigured,
  quotasMaintenance = false,
  quotasDegraded,
  onRetry,
  onSelectTab,
}: QuotasTabProps) {
  const { t } = useTranslation();

  return (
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
              onClick={onRetry}
              className="hit-44 rounded-full bg-warning/15 px-2.5 py-1 text-caption font-semibold text-warning transition-[transform,background-color] hover:bg-warning/25 active:scale-[0.98]"
            >
              {t("common.retry")}
            </button>
            <button
              type="button"
              onClick={() => onSelectTab("integrations")}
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
