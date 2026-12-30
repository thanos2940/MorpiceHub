import type { ScrollCue } from "../hooks/useScrollFade";

/**
 * Decorative left and right canvas-coloured edge fade overlays indicating
 * horizontal overflow. Rendered as sibling `aria-hidden="true"` elements.
 */
export function ScrollFadeOverlays({ left, right }: ScrollCue) {
  return (
    <>
      <div
        aria-hidden="true"
        data-scroll-fade="left"
        className={`pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-canvas via-canvas/80 to-transparent transition-opacity duration-200 ${
          left ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        aria-hidden="true"
        data-scroll-fade="right"
        className={`pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas via-canvas/80 to-transparent transition-opacity duration-200 ${
          right ? "opacity-100" : "opacity-0"
        }`}
      />
    </>
  );
}
