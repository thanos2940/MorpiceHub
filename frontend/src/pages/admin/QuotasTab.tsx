import { useTranslation } from "react-i18next";

import type { AdminQuotaUser, QuotaMeter } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, SlidersIcon } from "../../components/Icons";
import { QuotaMeterRow } from "../../components/QuotaMeterRow";
import { ServiceStatusNotice } from "../../components/ServiceStatusNotice";

export interface QuotasTabProps {
  quotas: AdminQuotaUser[];
  quotasConfigured: boolean;
  quotasMaintenance?: boolean;
  retrying?: boolean;
  onRetry?: () => void;
}

export default function QuotasTab({
  quotas,
  quotasConfigured,
  quotasMaintenance = false,
  retrying = false,
  onRetry,
}: QuotasTabProps) {
  const { t } = useTranslation();

  return (
    <div className="space-y-3">
      {!quotasConfigured ? (
        <EmptyState
          framed
          tone="amber"
          icon={<AlertIcon className="h-7 w-7" />}
          title={t("admin.ops.pulsarrNotConfigured")}
          blurb={t("admin.ops.pulsarrNotConfiguredBlurb")}
        />
      ) : quotasMaintenance ? (
        <ServiceStatusNotice
          kind="maintenance"
          variant="empty"
          framed
          title={t("admin.ops.quotasMaintenanceTitle")}
          message={t("admin.ops.quotasMaintenanceBlurb")}
          onRetry={onRetry}
          retrying={retrying}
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
          const hasStatusTags =
            qUser.role === "admin" || !qUser.can_request || heldTotal > 0;
          return (
            <article key={qUser.user_id} className="rounded-card bg-surface p-4 sm:p-5">
              <div>
                <h2 className="min-w-0 max-w-full whitespace-normal break-words text-body font-semibold text-label">
                  {qUser.username}
                </h2>
                {hasStatusTags && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {qUser.role === "admin" && (
                      <span className="tag tag-orange">{t("account.owner")}</span>
                    )}
                    {!qUser.can_request && (
                      <span className="tag tag-red">{t("admin.ops.requestsDisabledTag")}</span>
                    )}
                    {heldTotal > 0 && (
                      <span className="tag tag-amber">
                        {t("chat.widgets.pendingHeld", { count: heldTotal })}
                      </span>
                    )}
                  </div>
                )}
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
