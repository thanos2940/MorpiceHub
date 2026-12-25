import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

/**
 * Lightweight horizontal scroll container for Markdown tables in Chat.
 * Mirrors ScrollFadeStrip's ResizeObserver + MutationObserver + rAF-coalesced
 * warm-canvas edge fades without negative full-bleed margins or flex pill rows.
 */
export function MarkdownTableScroll({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const tableLabel = t("chat.scrollableTable", "Scrollable table");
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

  return (
    <div className="prose-table-wrap relative max-w-full">
      <div
        ref={scrollRef}
        tabIndex={0}
        role="region"
        aria-label={tableLabel}
        onScroll={scheduleUpdateScrollCue}
        className="prose-table-scroll overflow-x-auto overscroll-x-contain scrollbar-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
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

export default MarkdownTableScroll;
