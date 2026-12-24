import { useTranslation } from "react-i18next";

const REQUEST_TITLE_WIDTHS = ["w-4/5", "w-3/4", "w-5/6"] as const;
const REQUEST_SUBTITLE_WIDTHS = ["w-1/2", "w-2/5", "w-1/2"] as const;
const REQUEST_PROGRESS_WIDTHS = ["w-24", "w-28", "w-20"] as const;

/**
 * Geometry-matched placeholder for RequestCard and Subtitle job cards:
 * reserves space for the poster thumbnail, two title/meta lines, status pills,
 * and (by default in `"default"` variant) the progress track and bordered
 * action footer. Use `variant="compact"` where typical cards are shorter
 * without progress bars, or override `showProgress` / `showFooter` individually.
 */
export function RequestCardSkeleton({
  count = 3,
  variant = "default",
  showProgress,
  showFooter,
}: {
  count?: number;
  variant?: "default" | "compact";
  showProgress?: boolean;
  showFooter?: boolean;
}) {
  const { t } = useTranslation();
  const defaultExpanded = variant !== "compact";
  const renderProgress = showProgress ?? defaultExpanded;
  const renderFooter = showFooter ?? defaultExpanded;
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="grid grid-cols-1 gap-3 md:grid-cols-2"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex flex-col rounded-card bg-surface p-4">
          <div className="flex gap-3.5">
            <div className="skeleton h-24 w-16 shrink-0 rounded-[10px]" />
            <div className="min-w-0 flex-1 pt-0.5">
              <div
                className={`skeleton h-4 ${REQUEST_TITLE_WIDTHS[i % REQUEST_TITLE_WIDTHS.length]}`}
              />
              <div
                className={`skeleton mt-2 h-3.5 ${REQUEST_SUBTITLE_WIDTHS[i % REQUEST_SUBTITLE_WIDTHS.length]}`}
              />
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <div className="skeleton h-6 w-24 rounded-full" />
                <div className="skeleton h-5 w-14 rounded-full" />
              </div>
            </div>
          </div>

          {renderProgress && (
            <div className="mt-4">
              <div className="flex items-center justify-between gap-3">
                <div
                  className={`skeleton h-3 ${REQUEST_PROGRESS_WIDTHS[i % REQUEST_PROGRESS_WIDTHS.length]}`}
                />
                <div className="skeleton h-3 w-8" />
              </div>
              <div className="skeleton mt-1.5 h-1.5 w-full rounded-full" />
            </div>
          )}

          {renderFooter && (
            <div className="mt-3 flex items-center gap-2 border-t border-sep pt-3">
              <div className="skeleton h-9 flex-1 rounded-full" />
              <div className="skeleton h-9 flex-1 rounded-full" />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Geometry-matched placeholder for LeavingSoonCard:
 * reserves space for the poster thumbnail, two title/meta lines, countdown tag
 * pill, no progress track, and a bordered footer with two compact `btn-sm`
 * pill placeholders.
 */
export function LeavingSoonCardSkeleton({ count = 3 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="grid grid-cols-1 gap-3 md:grid-cols-2"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex flex-col rounded-card bg-surface p-4">
          <div className="flex gap-3.5">
            <div className="skeleton h-24 w-16 shrink-0 rounded-[10px]" />
            <div className="min-w-0 flex-1 pt-0.5">
              <div
                className={`skeleton h-4 ${REQUEST_TITLE_WIDTHS[i % REQUEST_TITLE_WIDTHS.length]}`}
              />
              <div
                className={`skeleton mt-2 h-3.5 ${REQUEST_SUBTITLE_WIDTHS[i % REQUEST_SUBTITLE_WIDTHS.length]}`}
              />
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <div className="skeleton h-6 w-24 rounded-full" />
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-sep pt-3">
            <div className="skeleton h-[34px] w-24 rounded-full" />
            <div className="skeleton h-[34px] w-32 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Poster search result rows matching Discover (Requests) and Library (Subtitles) search lists.
 */
export function SearchRowsSkeleton({ count = 4 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="group-list">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="row gap-3.5 py-3">
          <div className="skeleton h-[72px] w-12 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2 py-0.5">
            <div className="skeleton h-4 w-3/4" />
            <div className="skeleton h-3.5 w-1/3" />
            <div className="skeleton h-3 w-1/2" />
          </div>
          <div className="skeleton h-8 w-20 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}
