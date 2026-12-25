import { useCallback, useEffect, useRef, useState } from "react";

export type ScrollCue = {
  left: boolean;
  right: boolean;
};

/**
 * Tracks horizontal overflow on a scrollable container using ResizeObserver,
 * MutationObserver, document.fonts.ready, and rAF-coalesced layout reads.
 */
export function useScrollFade() {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const [scrollCue, setScrollCue] = useState<ScrollCue>({ left: false, right: false });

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

  return { scrollRef, scrollCue, scheduleUpdateScrollCue };
}
