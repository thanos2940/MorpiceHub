import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type UIEventHandler,
} from "react";
import { useTranslation } from "react-i18next";

export type ScrollFadeStripProps = Omit<HTMLAttributes<HTMLDivElement>, "className" | "onScroll"> & {
  children: ReactNode;
  /** Extra classes applied to the outer relative wrapper (e.g. `mt-4`, `mb-4`). */
  className?: string;
  /** Extra classes applied to the inner horizontal scrolling container (e.g. `pb-1`). */
  scrollClassName?: string;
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
  onScroll,
  ...rest
}: ScrollFadeStripProps) {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollCue, setScrollCue] = useState({ left: false, right: false });

  const updateScrollCue = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollCue((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  const scheduleScrollCueUpdate = useCallback(() => {
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame === "undefined") {
      updateScrollCue();
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      updateScrollCue();
    });
  }, [updateScrollCue]);

  const cancelScheduledUpdate = useCallback(() => {
    if (rafRef.current !== null) {
      if (typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = null;
    }
  }, []);

  useEffect(() => {
    scheduleScrollCueUpdate();
    const el = scrollRef.current;
    if (!el) return cancelScheduledUpdate;

    const cleanups: Array<() => void> = [];

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleScrollCueUpdate);
      cleanups.push(() => window.removeEventListener("resize", scheduleScrollCueUpdate));
    } else {
      const ro = new ResizeObserver(() => scheduleScrollCueUpdate());
      ro.observe(el);
      cleanups.push(() => ro.disconnect());
    }

    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(() => scheduleScrollCueUpdate());
      mo.observe(el, { childList: true, subtree: true, characterData: true });
      cleanups.push(() => mo.disconnect());
    }

    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) scheduleScrollCueUpdate();
      });
    }

    return () => {
      cancelled = true;
      cancelScheduledUpdate();
      for (const cleanup of cleanups) cleanup();
    };
  }, [scheduleScrollCueUpdate, cancelScheduledUpdate]);

  // Recompute whenever the active language changes (labels can grow/shrink).
  useEffect(() => {
    scheduleScrollCueUpdate();
  }, [scheduleScrollCueUpdate, lang]);

  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    scheduleScrollCueUpdate();
    onScroll?.(event);
  };

  const outerClasses = ["relative -mx-5 sm:-mx-6 lg:-mx-8", className]
    .filter(Boolean)
    .join(" ");
  const innerClasses = [
    "flex gap-2 overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8",
    scrollClassName,
  ]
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
      <div
        aria-hidden="true"
        data-scroll-fade="left"
        className={`pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-canvas via-canvas/80 to-transparent transition-opacity duration-200 ${
          scrollCue.left ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        aria-hidden="true"
        data-scroll-fade="right"
        className={`pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas via-canvas/80 to-transparent transition-opacity duration-200 ${
          scrollCue.right ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  );
}
