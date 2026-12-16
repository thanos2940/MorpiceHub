import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * Loading placeholders shaped like what is coming. A spinner says "wait";
 * a skeleton says "this is where your list will be", and nothing jumps when
 * the data lands.
 */
export function CardSkeleton({ count = 3 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="grid grid-cols-1 gap-3 md:grid-cols-2"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex gap-3.5 rounded-card bg-surface p-4">
          <div className="skeleton h-24 w-16 shrink-0 rounded-[10px]" />
          <div className="min-w-0 flex-1 space-y-2.5 pt-1">
            <div className="skeleton h-4 w-3/4" />
            <div className="skeleton h-3.5 w-1/2" />
            <div className="skeleton h-6 w-20 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function RowsSkeleton({ count = 4 }: { count?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="group-list">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="row">
          <div className="min-w-0 flex-1 space-y-2 py-1">
            <div className="skeleton h-4 w-2/3" />
            <div className="skeleton h-3 w-1/3" />
          </div>
          <div className="skeleton h-6 w-16 rounded-full" />
        </div>
      ))}
    </div>
  );
}

const REQUEST_TITLE_WIDTHS = ["w-4/5", "w-3/4", "w-5/6"] as const;
const REQUEST_SUBTITLE_WIDTHS = ["w-1/2", "w-2/5", "w-1/2"] as const;
const REQUEST_PROGRESS_WIDTHS = ["w-24", "w-28", "w-20"] as const;

/**
 * Geometry-matched placeholder for RequestCard and Subtitle job cards:
 * reserves space for the poster thumbnail, two title/meta lines, status pills,
 * download/translation progress track, and bordered action footer.
 */
export function RequestCardSkeleton({ count = 3 }: { count?: number }) {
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
                <div className="skeleton h-5 w-14 rounded-full" />
              </div>
            </div>
          </div>

          <div className="mt-4">
            <div className="flex items-center justify-between gap-3">
              <div
                className={`skeleton h-3 ${REQUEST_PROGRESS_WIDTHS[i % REQUEST_PROGRESS_WIDTHS.length]}`}
              />
              <div className="skeleton h-3 w-8" />
            </div>
            <div className="skeleton mt-1.5 h-1.5 w-full rounded-full" />
          </div>

          <div className="mt-3 flex items-center gap-2 border-t border-sep pt-3">
            <div className="skeleton h-9 flex-1 rounded-full" />
            <div className="skeleton h-9 flex-1 rounded-full" />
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
 * Matches Status page's health summary card above the 2x2 mobile / 4-column desktop StatCard grid.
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
 * Alternating user/assistant message bubbles while a past Chat conversation loads.
 */
export function ChatThreadSkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-6 pb-2 pt-3">
      <div className="flex justify-end">
        <div className="skeleton h-11 w-3/5 max-w-[260px] rounded-[22px] rounded-br-[8px]" />
      </div>

      <div className="min-w-0 space-y-2.5">
        <div className="skeleton h-6 w-32 rounded-full" />
        <div className="skeleton h-4 w-11/12" />
        <div className="skeleton h-4 w-5/6" />
        <div className="skeleton h-4 w-2/3" />
      </div>

      <div className="flex justify-end">
        <div className="skeleton h-11 w-1/2 max-w-[220px] rounded-[22px] rounded-br-[8px]" />
      </div>

      <div className="min-w-0 space-y-2.5">
        <div className="skeleton h-4 w-full" />
        <div className="skeleton h-4 w-4/5" />
        <div className="skeleton h-4 w-3/5" />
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
}: {
  src: string;
  alt?: string;
  className?: string;
}) {
  const ref = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);

  // An image already in the cache may finish before React attaches onLoad.
  useLayoutEffect(() => {
    setLoaded(Boolean(ref.current?.complete && ref.current.naturalWidth));
  }, [src]);

  return (
    <span className={`relative block shrink-0 overflow-hidden bg-fill-2 ${className}`}>
      <img
        ref={ref}
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        className={`h-full w-full object-cover transition-opacity duration-500 ease-smooth ${
          loaded ? "opacity-100" : "opacity-0"
        }`}
      />
    </span>
  );
}
