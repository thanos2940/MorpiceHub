import { useState } from "react";

import { FilmIcon } from "./Icons";
import { FadeImage } from "./FadeImage";

export function Poster({
  src,
  alt = "",
  className = "h-24 w-16 rounded-[10px]",
  iconClassName = "h-6 w-6",
  sizes,
}: {
  src: string | null | undefined;
  alt?: string;
  className?: string;
  iconClassName?: string;
  sizes?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (src && failedSrc !== src) {
    return (
      <FadeImage
        src={src}
        alt={alt}
        sizes={sizes}
        className={`${className} shadow-[0_6px_16px_-6px_rgb(0_0_0/0.55)] ring-1 ring-white/10`}
        onError={() => setFailedSrc(src)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${className} flex shrink-0 items-center justify-center bg-gradient-to-b from-surface-2 to-surface-solid text-label-3/70 ring-1 ring-inset ring-white/[0.08]`}
    >
      <FilmIcon className={iconClassName} />
    </span>
  );
}
