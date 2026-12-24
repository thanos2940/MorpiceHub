import { useTranslation } from "react-i18next";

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
 * (escalations, approvals, downloads, streams, quotas, mutations).
 */
export function AdminCardSkeleton({ count = 3 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-3">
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
