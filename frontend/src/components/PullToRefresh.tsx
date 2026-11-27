import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { haptic } from "../utils/haptics";
import { isTouchDevice } from "../utils/platform";
import { ArrowDownIcon, Spinner } from "./Icons";

const THRESHOLD = 64; // px of (damped) pull that arms a refresh
const MAX_PULL = 110;
const MIN_SPIN_MS = 600; // long enough to register as "it did something"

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
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!isTouchDevice()) return;
    const scroller = anchorRef.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!scroller) return;

    let startY: number | null = null;
    let armed = false;
    let current = 0;
    let busy = false;

    const onStart = (event: TouchEvent) => {
      startY = null;
      if (busy || event.touches.length !== 1 || scroller.scrollTop > 0) return;
      if (document.querySelector('[role="dialog"]')) return;
      startY = event.touches[0].clientY;
      armed = false;
    };

    const onMove = (event: TouchEvent) => {
      if (startY === null) return;
      const dy = event.touches[0].clientY - startY;
      if (scroller.scrollTop > 0 || dy <= 0) {
        if (current) {
          current = 0;
          setPull(0);
        }
        return;
      }
      current = Math.min(MAX_PULL, dy * 0.5);
      setPull(current);
      if (current >= THRESHOLD && !armed) {
        armed = true;
        haptic();
      } else if (current < THRESHOLD) {
        armed = false;
      }
    };

    const onEnd = async () => {
      if (startY === null) return;
      startY = null;
      if (armed) {
        armed = false;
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
      setPull(0);
    };

    scroller.addEventListener("touchstart", onStart, { passive: true });
    scroller.addEventListener("touchmove", onMove, { passive: true });
    scroller.addEventListener("touchend", onEnd, { passive: true });
    scroller.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  const visible = refreshing || pull > 4;
  const progress = refreshing ? 1 : Math.min(1, pull / THRESHOLD);

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" className="hidden" />
      {visible &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed inset-x-0 z-50 flex justify-center"
            style={{ top: "calc(var(--safe-top) + 58px)" }}
          >
            <div
              className="glass flex h-10 w-10 items-center justify-center rounded-full text-label-2"
              style={{
                opacity: progress,
                transform: `translateY(${refreshing ? 0 : (progress - 1) * 16}px) scale(${0.7 + progress * 0.3})`,
                transition: refreshing ? "transform 0.3s, opacity 0.3s" : "none",
              }}
            >
              {refreshing ? (
                <Spinner className="h-5 w-5 text-accent-text" />
              ) : (
                <span
                  className="transition-transform duration-300"
                  style={{ transform: progress >= 1 ? "rotate(180deg)" : "none" }}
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
