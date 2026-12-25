/**
 * Shared requestAnimationFrame drag scheduler modeled on Drawer's
 * `scheduleDragPlace`. Coalesces high-frequency pointermove updates to at most
 * one DOM write per animation frame and guarantees cancellation on pointer
 * release, pointer cancel, and component unmount.
 */
export interface DragFrameScheduler<T> {
  /** Queue `value` for the next animation frame, replacing any earlier unapplied value. */
  schedule: (value: T) => void;
  /** Cancel any pending animation frame and discard any unapplied value. */
  cancel: () => void;
  /** True while an animation frame is currently pending. */
  isPending: () => boolean;
}

export function createDragFrameScheduler<T>(
  apply: (value: T) => void,
): DragFrameScheduler<T> {
  let rafId: number | null = null;
  let hasLatest = false;
  let latest: T;

  const cancel = () => {
    hasLatest = false;
    if (rafId !== null) {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      } else if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
  };

  const flush = () => {
    rafId = null;
    if (!hasLatest) return;
    const value = latest;
    hasLatest = false;
    apply(value);
  };

  const schedule = (value: T) => {
    latest = value;
    hasLatest = true;
    if (rafId !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(flush);
    } else if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(flush);
    } else {
      flush();
    }
  };

  return {
    schedule,
    cancel,
    isPending: () => rafId !== null,
  };
}
