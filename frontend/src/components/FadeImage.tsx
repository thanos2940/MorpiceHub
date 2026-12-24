import { useLayoutEffect, useRef, useState } from "react";

import { resolveTmdbPosterImage } from "../utils/tmdbImage";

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
