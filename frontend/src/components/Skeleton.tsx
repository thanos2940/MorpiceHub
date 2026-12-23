import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { resolveTmdbPosterImage } from "../utils/tmdbImage";
import { ScrollFadeStrip } from "./ScrollFadeStrip";

export { RowsSkeleton } from "./RowsSkeleton";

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

export type MobileAlertStripSkeletonVariant =
  | "stuck"
  | "stuck-with-quota"
  | "quota"
  | "quota-exceeded";

/**
 * Mobile-only (`sm:hidden`) placeholder reserving the height of
 * MobileRequestsAlertStrip on `/requests` when cached or prior session state
 * indicates active quota or stuck alerts.
 */
export function MobileAlertStripSkeleton({
  variant = "stuck",
}: {
  variant?: MobileAlertStripSkeletonVariant;
}) {
  const { t } = useTranslation();
  const isStuck = variant === "stuck" || variant === "stuck-with-quota";
  const hasAmberRing = isStuck || variant === "quota-exceeded";

  if (!isStuck) {
    return (
      <section
        role="status"
        aria-label={t("common.loading")}
        className={`mb-4 flex items-center overflow-hidden rounded-card bg-surface sm:hidden ${
          hasAmberRing
            ? "min-h-[76px] ring-1 ring-inset ring-warning/25 min-[400px]:min-h-[58px]"
            : "min-h-[58px]"
        }`}
      >
        <div className="flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {variant === "quota-exceeded" && (
              <div className="skeleton h-8 w-8 shrink-0 rounded-[9px]" />
            )}
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="skeleton h-4 w-36 max-w-full" />
              <div className="skeleton h-3 w-28 max-w-full" />
            </div>
          </div>
          <div className="skeleton h-4 w-4 shrink-0 rounded" />
        </div>
      </section>
    );
  }

  return (
    <section
      role="status"
      aria-label={t("common.loading")}
      className={`mb-4 flex flex-col justify-between overflow-hidden rounded-card bg-surface ring-1 ring-inset ring-warning/25 sm:hidden ${
        variant === "stuck-with-quota"
          ? "min-h-[238px] min-[400px]:min-h-[216px]"
          : "min-h-[214px] min-[400px]:min-h-[188px]"
      }`}
    >
      <div className="flex flex-1 flex-col justify-between space-y-3 p-3.5">
        <div className="flex items-start gap-3">
          <div className="skeleton h-8 w-8 shrink-0 rounded-[9px]" />
          <div className="min-w-0 flex-1 space-y-2 pt-0.5">
            <div className="skeleton h-4 w-4/5" />
            <div className="skeleton h-3 w-full" />
            <div className="skeleton h-3 w-5/6" />
            {variant === "stuck" && <div className="skeleton h-3 w-2/3" />}
          </div>
        </div>
        <div className="skeleton h-11 w-full rounded-full" />
      </div>
      {variant === "stuck-with-quota" && (
        <div className="flex min-h-[54px] items-center justify-between gap-2 border-t border-sep px-3.5 py-2.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="skeleton h-3 w-2/3" />
            <div className="skeleton h-3 w-1/2" />
          </div>
          <div className="skeleton h-4 w-4 shrink-0 rounded" />
        </div>
      )}
    </section>
  );
}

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

/**
 * A poster that fades in once it has loaded, over a quiet placeholder,
 * instead of popping in line by line. `className` sizes and rounds it.
 */
export function FadeImage({
  src,
  alt = "",
  className = "",
  sizes,
  onError,
}: {
  src: string;
  alt?: string;
  className?: string;
  sizes?: string;
  onError?: () => void;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [errorState, setErrorState] = useState<{
    src: string;
    phase: "primary" | "fallback" | "failed";
  }>({ src, phase: "primary" });

  const resolved = resolveTmdbPosterImage(src, { className, sizes });
  const phase = errorState.src === src ? errorState.phase : "primary";

  const imgSrc = phase === "fallback" ? resolved.originalSrc : resolved.src;
  const imgSrcSet = phase === "primary" ? resolved.srcSet : undefined;
  const imgSizes = phase === "primary" ? resolved.sizes : undefined;

  // An image already in the cache may finish before React attaches onLoad.
  useLayoutEffect(() => {
    setLoaded(Boolean(ref.current?.complete && ref.current.naturalWidth));
  }, [imgSrc, imgSrcSet]);

  const handleError = () => {
    setLoaded(false);
    if (phase === "primary" && resolved.isTmdb) {
      setErrorState({ src, phase: "fallback" });
      return;
    }
    setErrorState({ src, phase: "failed" });
    onError?.();
  };

  return (
    <span className={`relative block shrink-0 overflow-hidden bg-fill-2 ${className}`}>
      {phase !== "failed" && (
        <img
          ref={ref}
          src={imgSrc}
          srcSet={imgSrcSet}
          sizes={imgSizes}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={handleError}
          className={`h-full w-full object-cover transition-opacity duration-500 ease-smooth ${
            loaded ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
    </span>
  );
}
