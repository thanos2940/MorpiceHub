import { useTranslation } from "react-i18next";

const RECENT_TITLE_WIDTHS = ["w-3/5", "w-1/2"] as const;

/**
 * Geometry-matched placeholder for the Recently Watched quick-pick section on
 * `/subtitles`, reserving the section heading and two `.row` entries in `.group-list`.
 */
export function RecentWatchedSkeleton({ count = 2 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <section role="status" aria-label={t("common.loading")}>
      <div className="mb-2.5">
        <div className="px-1 pb-3">
          <div className="skeleton h-6 w-40" />
        </div>
        <div className="mt-0.5 px-1">
          <div className="skeleton h-4 w-56 max-w-full" />
        </div>
      </div>
      <div className="group-list">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="row gap-3.5 py-2.5">
            <div className="skeleton h-14 w-9 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-2">
              <div
                className={`skeleton h-4 ${RECENT_TITLE_WIDTHS[i % RECENT_TITLE_WIDTHS.length]}`}
              />
              <div className="skeleton h-3 w-1/3" />
            </div>
            <div className="skeleton h-5 w-5 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </section>
  );
}
