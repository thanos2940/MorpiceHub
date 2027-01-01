import type { ScrollCue } from "../hooks/useScrollFade";

export type ScrollFadeOverlaysProps = ScrollCue & {
  /** Width classes for each fade overlay (defaults to `w-10`). */
  widthClassName?: string;
};

/**
 * Decorative left and right canvas-coloured edge fade overlays indicating
 * horizontal overflow. Rendered as sibling `aria-hidden="true"` elements.
 */
export function ScrollFadeOverlays({
  left,
  right,
  widthClassName = "w-10",
}: ScrollFadeOverlaysProps) {
  const fadeTail = "via-canvas/80 to-transparent transition-opacity duration-200";
  return (
    <>
      <div
        aria-hidden="true"
        data-scroll-fade="left"
        className={`pointer-events-none absolute inset-y-0 left-0 ${widthClassName} bg-gradient-to-r from-canvas ${fadeTail} ${
          left ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        aria-hidden="true"
        data-scroll-fade="right"
        className={`pointer-events-none absolute inset-y-0 right-0 ${widthClassName} bg-gradient-to-l from-canvas ${fadeTail} ${
          right ? "opacity-100" : "opacity-0"
        }`}
      />
    </>
  );
}
