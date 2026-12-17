import { FilmIcon } from "./Icons";
import { FadeImage } from "./Skeleton";

export function Poster({
  src,
  alt = "",
  className = "h-24 w-16 rounded-[10px]",
  iconClassName = "h-6 w-6",
}: {
  src: string | null | undefined;
  alt?: string;
  className?: string;
  iconClassName?: string;
}) {
  if (src) {
    return <FadeImage src={src} alt={alt} className={`${className} ring-1 ring-white/10`} />;
  }
  return (
    <span
      aria-hidden="true"
      className={`${className} flex shrink-0 items-center justify-center bg-fill-2 text-label-3`}
    >
      <FilmIcon className={iconClassName} />
    </span>
  );
}
