import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { haptic } from "../utils/haptics";
import { isTouchDevice } from "../utils/platform";
import { ArrowDownIcon, Spinner } from "./Icons";

const THRESHOLD = 64; // px of (damped) pull that arms a refresh
const MAX_PULL = 110;
const MIN_SPIN_MS = 600; // long enough to register as "it did something"

function applyIndicatorStyle(el: HTMLDivElement, pull: number, refreshing: boolean) {
  const progress = refreshing ? 1 : Math.min(1, pull / THRESHOLD);
  el.style.opacity = String(progress);
  el.style.transform = `translateY(${refreshing ? 0 : (progress - 1) * 16}px) scale(${0.7 + progress * 0.3})`;
}

/**
 * Pull down at the top of a list to refresh it.
 *
 * An installed web app has no browser pull-to-refresh, and the lists here
 * poll on their own — but people reach for the gesture anyway, especially
 * right after asking for something. Drop this anywhere inside a page: it finds
 * the pane that page scrolls in and listens there. Touch screens only.
 */
export function PullToRefresh({ onRefresh }: { onRefresh: () => Promise<unknown> }) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const pullRef = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const [visible, setVisible] = useState(false);
  const [armed, setArmed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  useLayoutEffect(() => {
    const el = indicatorRef.current;
    if (!el) return;
    applyIndicatorStyle(el, pullRef.current, refreshing);
  }, [visible, refreshing]);

  useEffect(() => {
    if (!isTouchDevice()) return;
    const scroller = anchorRef.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!scroller) return;

    let startY: number | null = null;
    let isArmed = false;
    let isVisible = false;
    let current = 0;
    let busy = false;
    let rafId = 0;

    const schedulePaint = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const el = indicatorRef.current;
        if (el && !busy) {
          applyIndicatorStyle(el, current, false);
        }
      });
    };

    const onStart = (event: TouchEvent) => {
      startY = null;
      if (busy || event.touches.length !== 1 || scroller.scrollTop > 0) return;
      if (document.querySelector('[role="dialog"]')) return;
      startY = event.touches[0].clientY;
      isArmed = false;
    };

    const onMove = (event: TouchEvent) => {
      if (startY === null) return;
      const dy = event.touches[0].clientY - startY;
      if (scroller.scrollTop > 0 || dy <= 0) {
        if (current !== 0) {
          current = 0;
          pullRef.current = 0;
          if (isVisible) {
            isVisible = false;
            setVisible(false);
          }
          if (isArmed) {
            isArmed = false;
            setArmed(false);
          }
          schedulePaint();
        }
        return;
      }
      current = Math.min(MAX_PULL, dy * 0.5);
      pullRef.current = current;

      const nextVisible = current > 4;
      if (nextVisible !== isVisible) {
        isVisible = nextVisible;
        setVisible(nextVisible);
      }

      const nextArmed = current >= THRESHOLD;
      if (nextArmed !== isArmed) {
        isArmed = nextArmed;
        setArmed(nextArmed);
        if (nextArmed) haptic();
      }

      schedulePaint();
    };

    const onEnd = async () => {
      if (startY === null) return;
      startY = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (isArmed) {
        isArmed = false;
        setArmed(false);
        busy = true;
        setRefreshing(true);
        const started = performance.now();
        try {
          await onRefreshRef.current();
        } catch {
          /* the page shows its own error state */
        }
        const remaining = MIN_SPIN_MS - (performance.now() - started);
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
        setRefreshing(false);
        busy = false;
      }
      current = 0;
      pullRef.current = 0;
      if (isVisible) {
        isVisible = false;
        setVisible(false);
      }
    };

    scroller.addEventListener("touchstart", onStart, { passive: true });
    scroller.addEventListener("touchmove", onMove, { passive: true });
    scroller.addEventListener("touchend", onEnd, { passive: true });
    scroller.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" className="hidden" />
      {(visible || refreshing) &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed inset-x-0 z-50 flex justify-center"
            style={{ top: "calc(var(--safe-top) + 58px)" }}
          >
            <div
              ref={indicatorRef}
              className="glass flex h-10 w-10 items-center justify-center rounded-full text-label-2"
              style={{
                transition: refreshing ? "transform 0.3s, opacity 0.3s" : "none",
              }}
            >
              {refreshing ? (
                <Spinner className="h-5 w-5 text-accent-text" />
              ) : (
                <span
                  className="transition-transform duration-300"
                  style={{ transform: armed ? "rotate(180deg)" : "none" }}
                >
                  <ArrowDownIcon className="h-5 w-5 [stroke-width:2.2]" />
                </span>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
