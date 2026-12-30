import { useTranslation } from "react-i18next";

import { ScrollFadeStrip } from "../../components/ScrollFadeStrip";

const RECENT_TITLE_WIDTHS = ["w-4/5", "w-3/5", "w-2/3", "w-3/4"] as const;

/**
 * Geometry-matched placeholder for the Recently Watched horizontal poster shelf
 * on `/subtitles`, reserving the section heading and compact poster cards.
 */
export function RecentWatchedSkeleton({ count = 4 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <section role="status" aria-label={t("common.loading")}>
      <div className="mb-2.5">
        <div className="px-1 pb-2">
          <div className="skeleton h-6 w-40" />
        </div>
        <div className="mt-0.5 px-1">
          <div className="skeleton h-4 w-56 max-w-full" />
        </div>
      </div>
      <ScrollFadeStrip data-no-tab-swipe="" scrollClassName="gap-2.5 pb-1.5">
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            className="w-[118px] shrink-0 rounded-[14px] bg-surface p-2 sm:w-[132px]"
          >
            <div className="skeleton aspect-[2/3] w-full rounded-[9px]" />
            <div
              className={`skeleton mt-2 h-3.5 ${RECENT_TITLE_WIDTHS[i % RECENT_TITLE_WIDTHS.length]}`}
            />
            <div className="skeleton mt-1.5 h-3 w-1/2" />
          </div>
        ))}
      </ScrollFadeStrip>
    </section>
  );
}
