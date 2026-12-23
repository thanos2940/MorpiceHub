import { useEffect, useRef, type RefObject } from "react";

import { haptic } from "../utils/haptics";
import { isIOS, isModalOpen, isStandalone } from "../utils/platform";

export const SWIPE_BACK_EDGE_PX = 26; // px from the left edge where the gesture may start
const COMMIT_FRACTION = 0.32; // of the screen width
const COMMIT_VELOCITY = 0.5; // px per ms

/**
 * iOS's swipe-from-the-left-edge to go back.
 *
 * A home-screen web app on iPhone gets no back gesture of its own — Safari's
 * lives in the browser chrome, which an installed app does not have. So
 * screens with a back button get it here: the page follows the finger, and
 * letting go past a third of the screen (or with a flick) goes back.
 *
 * Only in the installed app on iOS. In a browser tab Safari already does
 * this, and Android has its own system back gesture; doubling either up would
 * fight the platform.
 */
export function useSwipeBack(
  targetRef: RefObject<HTMLElement>,
  onBack: (() => void) | undefined,
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const enabled = Boolean(onBack);

  useEffect(() => {
    if (!enabled || !isIOS() || !isStandalone()) return;

    let start: { x: number; y: number; t: number } | null = null;
    let tracking = false;
    let dx = 0;

    const page = () => targetRef.current;

    const reset = (animate: boolean) => {
      const el = page();
      if (!el) return;
      el.style.transition = animate
        ? "transform 0.35s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.35s ease"
        : "none";
      el.style.transform = "";
      el.style.opacity = "";
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      // A sheet or dialog on top owns the screen.
      if (isModalOpen()) return;
      const touch = event.touches[0];
      if (touch.clientX > SWIPE_BACK_EDGE_PX) return;
      start = { x: touch.clientX, y: touch.clientY, t: performance.now() };
      tracking = false;
      dx = 0;
    };

    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const touch = event.touches[0];
      const moveX = touch.clientX - start.x;
      const moveY = touch.clientY - start.y;
      if (!tracking) {
        // Mostly vertical: this is a scroll, not a swipe. Let it go.
        if (Math.abs(moveY) > 10 && Math.abs(moveY) > Math.abs(moveX)) {
          start = null;
          return;
        }
        if (moveX < 8) return;
        tracking = true;
        const el = page();
        if (el) el.style.transition = "none";
      }
      event.preventDefault();
      dx = Math.max(0, moveX);
      const el = page();
      if (el) {
        el.style.transform = `translate3d(${dx}px, 0, 0)`;
        el.style.opacity = String(1 - Math.min(0.5, dx / (window.innerWidth * 1.6)));
      }
    };

    const onEnd = () => {
      if (!start) return;
      const wasTracking = tracking;
      const velocity = dx / Math.max(1, performance.now() - start.t);
      start = null;
      tracking = false;
      if (!wasTracking) return;

      const el = page();
      if (dx > window.innerWidth * COMMIT_FRACTION || (dx > 40 && velocity > COMMIT_VELOCITY)) {
        haptic();
        if (el) {
          el.style.transition =
            "transform 0.24s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.24s ease";
          el.style.transform = `translate3d(${window.innerWidth}px, 0, 0)`;
          el.style.opacity = "0";
        }
        window.setTimeout(() => {
          onBackRef.current?.();
          // The same element may stay on screen for an in-page step (a wizard
          // going back a step), so put it back where it belongs.
          requestAnimationFrame(() => reset(false));
        }, 220);
      } else {
        reset(true);
      }
      dx = 0;
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
      reset(false);
    };
  }, [enabled, targetRef]);
}
