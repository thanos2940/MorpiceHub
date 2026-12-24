import { useTranslation } from "react-i18next";

import { ScrollFadeStrip } from "./ScrollFadeStrip";

const FILTER_PILL_WIDTHS = ["w-16", "w-32", "w-24", "w-28"] as const;

/**
 * Geometry-matched placeholder for horizontal filter pill strips wrapped in
 * ScrollFadeStrip on `/requests` and `/subtitles`.
 */
export function FilterStripSkeleton({
  count = 4,
  className,
}: {
  count?: number;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <ScrollFadeStrip
      className={className}
      scrollClassName="pb-1"
      role="status"
      aria-label={t("common.loading")}
    >
      {Array.from({ length: count }, (_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className={`skeleton h-11 shrink-0 rounded-full ${FILTER_PILL_WIDTHS[i % FILTER_PILL_WIDTHS.length]}`}
        />
      ))}
    </ScrollFadeStrip>
  );
}
