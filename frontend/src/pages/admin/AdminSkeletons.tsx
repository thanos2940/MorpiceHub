import { useTranslation } from "react-i18next";

import { ScrollFadeStrip } from "../../components/ScrollFadeStrip";

const ESCALATION_FILTER_PILL_WIDTHS = ["w-16", "w-32", "w-24"] as const;

/**
 * Matches Admin's Server & Streams health summary card above the 2x2 mobile / 4-column desktop StatCard grid.
 */
export function StatusGridSkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-4">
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

/**
 * Stacked multi-line cards matching Admin card tabs
 * (approvals, downloads, quotas, mutations) and composed inside AdminEscalationsSkeleton.
 */
export function AdminCardSkeleton({
  count = 3,
  decorative = false,
}: {
  count?: number;
  /** Omit role="status" when already wrapped in an outer status shell. */
  decorative?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      role={decorative ? undefined : "status"}
      aria-label={decorative ? undefined : t("common.loading")}
      aria-hidden={decorative ? "true" : undefined}
      className="space-y-3"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="rounded-card bg-surface p-4 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="skeleton h-4 w-2/5" />
              <div className="skeleton h-3 w-1/3" />
            </div>
            <div className="skeleton h-6 w-20 shrink-0 rounded-full" />
          </div>
          <div className="mt-3 space-y-2">
            <div className="skeleton h-4 w-11/12" />
            <div className="skeleton h-4 w-3/4" />
          </div>
          <div className="mt-4 flex flex-wrap gap-2 border-t border-sep pt-3">
            <div className="skeleton h-9 w-28 rounded-full" />
            <div className="skeleton h-9 w-24 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Geometry-matched placeholder for Admin's Escalations tab:
 * 3-pill ScrollFadeStrip filter bar above stacked escalation cards.
 */
export function AdminEscalationsSkeleton({ count = 3 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-4">
      <ScrollFadeStrip scrollClassName="pb-1" aria-hidden="true">
        {ESCALATION_FILTER_PILL_WIDTHS.map((widthClass, i) => (
          <div
            key={i}
            aria-hidden="true"
            className={`skeleton h-11 shrink-0 rounded-full ${widthClass}`}
          />
        ))}
      </ScrollFadeStrip>
      <AdminCardSkeleton count={count} decorative />
    </div>
  );
}

/**
 * Geometry-matched placeholder for Admin's Users tab:
 * UserInviteForm card (~500px, midpoint of 486px EN / 516px EL) above
 * a grouped list of multi-line user rows (~140px each).
 */
export function AdminUsersSkeleton({ count = 3 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-4">
      <section aria-hidden="true" className="rounded-card bg-surface p-4 sm:p-5">
        <div className="skeleton h-6 w-40" />
        <div className="mt-1.5 space-y-1.5">
          <div className="skeleton h-4 w-full" />
          <div className="skeleton h-4 w-4/5" />
        </div>

        <div className="mt-4 space-y-3.5">
          <div className="skeleton h-12 w-full rounded-[14px]" />
          <div className="skeleton h-12 w-full rounded-[14px]" />

          <div>
            <div className="skeleton mb-2 h-4 w-32" />
            <div className="flex flex-wrap gap-2">
              <div className="skeleton h-11 w-28 rounded-full" />
              <div className="skeleton h-11 w-24 rounded-full" />
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex min-h-[44px] items-center gap-2.5 py-2">
              <div className="skeleton h-4 w-4 shrink-0 rounded" />
              <div className="skeleton h-4 w-52 max-w-full" />
            </div>

            <div>
              <div className="skeleton mb-2 h-4 w-40" />
              <div className="flex flex-wrap gap-2">
                <div className="skeleton h-11 w-24 rounded-full" />
                <div className="skeleton h-11 w-24 rounded-full" />
              </div>
            </div>
          </div>

          <div className="pt-1">
            <div className="skeleton h-10 w-36 rounded-full" />
          </div>
        </div>
      </section>

      <div aria-hidden="true" className="group-list">
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            className="row flex-col items-stretch justify-between gap-3 py-3 sm:flex-row sm:items-center"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <div className="skeleton h-5 w-28" />
                <div className="skeleton h-5 w-16 rounded-full" />
              </div>
              <div className="skeleton mt-1.5 h-3.5 w-36" />
              <div className="mt-2 flex flex-wrap gap-1">
                <div className="skeleton h-6 w-20 rounded-full" />
                <div className="skeleton h-6 w-16 rounded-full" />
                <div className="skeleton h-6 w-14 rounded-full" />
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2.5">
              <div className="skeleton h-3.5 w-24" />
              <div className="skeleton h-[31px] w-[51px] shrink-0 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Geometry-matched placeholder for Admin's Integrations tab:
 * summary + Force refresh bar (~46px, midpoint of 34px EN / 60px EL) above
 * a grouped list of multi-line diagnostic items (~150px each).
 */
export function AdminIntegrationsSkeleton({ count = 4 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-3">
      <div
        aria-hidden="true"
        className="flex min-h-[46px] flex-wrap items-center justify-between gap-2 px-1"
      >
        <div className="skeleton h-4 w-36" />
        <div className="skeleton h-[34px] w-32 rounded-full" />
      </div>

      <div aria-hidden="true" className="group-list">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="flex flex-col gap-3 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="skeleton h-2.5 w-2.5 shrink-0 rounded-full" />
                <div className="skeleton h-5 w-24" />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="skeleton h-6 w-20 rounded-full" />
                <div className="skeleton h-6 w-20 rounded-full" />
                <div className="skeleton h-6 w-14 rounded-full" />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="skeleton h-3.5 w-40" />
              <div className="flex flex-wrap items-center gap-3">
                <div className="skeleton h-[34px] w-24 rounded-full" />
                <div className="flex items-center gap-2">
                  <div className="skeleton h-3.5 w-20" />
                  <div className="skeleton h-[31px] w-[51px] shrink-0 rounded-full" />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
