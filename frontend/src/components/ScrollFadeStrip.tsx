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
  const rafIdRef = useRef<number | null>(null);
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

  const scheduleUpdateScrollCue = useCallback(() => {
    if (typeof requestAnimationFrame === "undefined") {
      updateScrollCue();
      return;
    }
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      updateScrollCue();
    });
  }, [updateScrollCue]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    scheduleUpdateScrollCue();

    const cleanups: Array<() => void> = [];

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleUpdateScrollCue);
      cleanups.push(() => window.removeEventListener("resize", scheduleUpdateScrollCue));
    } else {
      const ro = new ResizeObserver(() => scheduleUpdateScrollCue());
      ro.observe(el);
      cleanups.push(() => ro.disconnect());
    }

    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(() => scheduleUpdateScrollCue());
      mo.observe(el, { childList: true, subtree: true, characterData: true });
      cleanups.push(() => mo.disconnect());
    }

    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) scheduleUpdateScrollCue();
      });
    }

    return () => {
      cancelled = true;
      if (rafIdRef.current !== null) {
        if (typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(rafIdRef.current);
        }
        rafIdRef.current = null;
      }
      for (const cleanup of cleanups) cleanup();
    };
  }, [scheduleUpdateScrollCue]);

  // Recompute whenever the active language changes (labels can grow/shrink).
  useEffect(() => {
    scheduleUpdateScrollCue();
  }, [scheduleUpdateScrollCue, lang]);

  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    scheduleUpdateScrollCue();
    onScroll?.(event);
  };

  const outerClasses = `relative -mx-5 sm:-mx-6 lg:-mx-8${className ? ` ${className}` : ""}`;
  const innerClasses = `flex gap-2 overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8 scroll-px-5 sm:scroll-px-6 lg:scroll-px-8${scrollClassName ? ` ${scrollClassName}` : ""}`;
  const fadeTail = "via-canvas/80 to-transparent transition-opacity duration-200";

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
        className={`pointer-events-none absolute inset-y-0 left-0 w-5 sm:w-6 lg:w-8 bg-gradient-to-r from-canvas ${fadeTail} ${
          scrollCue.left ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        aria-hidden="true"
        data-scroll-fade="right"
        className={`pointer-events-none absolute inset-y-0 right-0 w-5 sm:w-6 lg:w-8 bg-gradient-to-l from-canvas ${fadeTail} ${
          scrollCue.right ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  );
}
