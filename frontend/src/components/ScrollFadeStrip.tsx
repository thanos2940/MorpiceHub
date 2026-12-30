import {
  useEffect,
  type HTMLAttributes,
  type ReactNode,
  type UIEventHandler,
} from "react";
import { useTranslation } from "react-i18next";
import { useScrollFade } from "../hooks/useScrollFade";
import { ScrollFadeOverlays } from "./ScrollFadeOverlays";

export type ScrollFadeStripProps = Omit<HTMLAttributes<HTMLDivElement>, "className" | "onScroll"> & {
  children: ReactNode;
  /** Extra classes applied to the outer relative wrapper (e.g. `mt-4`, `mb-4`). */
  className?: string;
  /** Extra classes applied to the inner horizontal scrolling container (e.g. `pb-1`). */
  scrollClassName?: string;
  /** Gutter bleed preset matching either page padding (`px-5 sm:px-6 lg:px-8`) or mobile dock padding (`px-4 sm:px-0`). */
  bleed?: "page" | "dock";
  /** Optional scroll listener forwarded from the inner scrolling container. */
  onScroll?: UIEventHandler<HTMLDivElement>;
};

/**
 * Full-bleed horizontal scrolling pill strip with soft canvas-coloured edge
 * fade overlays whenever content overflows left or right.
 *
 * All HTML and ARIA attributes (e.g. `role="tablist"`, `aria-label`) are
 * passed directly to the inner scrolling container so screen readers and
 * keyboard tab navigation remain intact while decorative gradients stay
 * sibling `aria-hidden="true"` overlays.
 */
export function ScrollFadeStrip({
  children,
  className,
  scrollClassName,
  bleed = "page",
  onScroll,
  ...rest
}: ScrollFadeStripProps) {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  const { scrollRef, scrollCue, scheduleUpdateScrollCue } = useScrollFade();

  // Recompute whenever the active language changes (labels can grow/shrink).
  useEffect(() => {
    scheduleUpdateScrollCue();
  }, [scheduleUpdateScrollCue, lang]);

  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    scheduleUpdateScrollCue();
    onScroll?.(event);
  };

  const outerBleed = bleed === "dock" ? "-mx-4 sm:mx-0" : "-mx-5 sm:-mx-6 lg:-mx-8";
  const innerBase =
    bleed === "dock"
      ? "flex gap-2 overflow-x-auto px-4 scrollbar-none sm:px-0"
      : "flex gap-2 overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8";
  const outerClasses = [`relative ${outerBleed}`, className]
    .filter(Boolean)
    .join(" ");
  const innerClasses = [innerBase, scrollClassName]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={outerClasses}>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={innerClasses}
        {...rest}
      >
        {children}
      </div>
      <ScrollFadeOverlays left={scrollCue.left} right={scrollCue.right} />
    </div>
  );
}
