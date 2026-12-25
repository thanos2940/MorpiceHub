import { useEffect, useRef, type RefObject } from "react";

import { createDragFrameScheduler } from "../utils/dragFrame";
import { SWIPE_BACK_EDGE_PX } from "../utils/gestureLock";
import { haptic } from "../utils/haptics";
import { isIOS, isModalOpen, isStandalone } from "../utils/platform";
import { prefersReducedMotion } from "../utils/scroll";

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
export interface AttachSwipeBackOptions {
  target: HTMLElement;
  onBack: () => void;
}

export function attachSwipeBack({ target, onBack }: AttachSwipeBackOptions): () => void {
  let start: { pointerId: number; x: number; y: number; t: number } | null = null;
  let tracking = false;
  let dx = 0;
  let commitTimer: number | null = null;
  let resetRaf: number | null = null;

  const addedTouchPanY =
    typeof target.classList?.contains === "function" &&
    typeof target.classList?.add === "function" &&
    !target.classList.contains("touch-pan-y");
  if (addedTouchPanY) {
    target.classList.add("touch-pan-y");
  }

  const dragFrame = createDragFrameScheduler<number>((offset) => {
    target.style.transform = `translate3d(${offset}px, 0, 0)`;
    target.style.opacity = String(1 - Math.min(0.5, offset / (window.innerWidth * 1.6)));
  });

  const releaseCapture = (pointerId: number) => {
    try {
      if (typeof target.hasPointerCapture === "function" && target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture may already have been released by the browser.
    }
  };

  const reset = (animate: boolean) => {
    const motion = animate && !prefersReducedMotion();
    target.style.transition = motion
      ? "transform 0.35s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.35s ease"
      : "none";
    target.style.transform = "";
    target.style.opacity = "";
  };

  const onCancel = (event?: PointerEvent) => {
    if (event && start && event.pointerId !== start.pointerId) return;
    dragFrame.cancel();
    const active = start;
    const wasTracking = tracking;
    start = null;
    tracking = false;
    dx = 0;
    if (active) releaseCapture(active.pointerId);
    if (wasTracking) reset(true);
  };

  const onStart = (event: PointerEvent) => {
    if (event.pointerType === "mouse") return;
    if (event.isPrimary === false || (start && start.pointerId !== event.pointerId)) {
      if (start) onCancel();
      return;
    }
    if (event.clientX > SWIPE_BACK_EDGE_PX) return;
    // A sheet or dialog on top owns the screen.
    if (isModalOpen()) return;
    start = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, t: performance.now() };
    tracking = false;
    dx = 0;
  };

  const onMove = (event: PointerEvent) => {
    if (!start || event.pointerId !== start.pointerId) return;
    const moveX = event.clientX - start.x;
    const moveY = event.clientY - start.y;
    if (!tracking) {
      // Mostly vertical: this is a scroll, not a swipe. Let it go.
      if (Math.abs(moveY) > 10 && Math.abs(moveY) > Math.abs(moveX)) {
        start = null;
        return;
      }
      if (moveX < 8) return;
      tracking = true;
      try {
        target.setPointerCapture?.(start.pointerId);
      } catch {
        // The pointer may already be gone; the drag still works without it.
      }
      target.style.transition = "none";
    }
    dx = Math.max(0, moveX);
    dragFrame.schedule(dx);
  };

  const onEnd = (event: PointerEvent) => {
    if (!start || event.pointerId !== start.pointerId) return;
    dragFrame.cancel();
    const active = start;
    const wasTracking = tracking;
    const velocity = dx / Math.max(1, performance.now() - active.t);
    start = null;
    tracking = false;
    releaseCapture(active.pointerId);
    if (!wasTracking) return;

    if (dx > window.innerWidth * COMMIT_FRACTION || (dx > 40 && velocity > COMMIT_VELOCITY)) {
      haptic();
      if (prefersReducedMotion()) {
        reset(false);
        onBack();
      } else {
        target.style.transition =
          "transform 0.24s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.24s ease";
        target.style.transform = `translate3d(${window.innerWidth}px, 0, 0)`;
        target.style.opacity = "0";
        if (commitTimer !== null) window.clearTimeout(commitTimer);
        commitTimer = window.setTimeout(() => {
          commitTimer = null;
          onBack();
          // The same element may stay on screen for an in-page step (a wizard
          // going back a step), so put it back where it belongs.
          resetRaf = window.requestAnimationFrame(() => {
            resetRaf = null;
            reset(false);
          });
        }, 220);
      }
    } else {
      reset(true);
    }
    dx = 0;
  };

  target.addEventListener("pointerdown", onStart);
  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", onEnd);
  target.addEventListener("pointercancel", onCancel);
  return () => {
    dragFrame.cancel();
    if (start) releaseCapture(start.pointerId);
    start = null;
    tracking = false;
    dx = 0;
    if (commitTimer !== null) {
      window.clearTimeout(commitTimer);
      commitTimer = null;
    }
    if (resetRaf !== null) {
      window.cancelAnimationFrame(resetRaf);
      resetRaf = null;
    }
    target.removeEventListener("pointerdown", onStart);
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", onEnd);
    target.removeEventListener("pointercancel", onCancel);
    if (addedTouchPanY) {
      target.classList?.remove("touch-pan-y");
    }
    reset(false);
  };
}

export function useSwipeBack(
  targetRef: RefObject<HTMLElement>,
  onBack: (() => void) | undefined,
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const enabled = Boolean(onBack);

  useEffect(() => {
    const target = targetRef.current;
    if (!enabled || !target || !isIOS() || !isStandalone()) return;
    return attachSwipeBack({
      target,
      onBack: () => onBackRef.current?.(),
    });
  }, [enabled, targetRef]);
}
