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
