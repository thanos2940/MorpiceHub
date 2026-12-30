import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { useModalDialog } from "../hooks/useModalDialog";
import { usePresence } from "../hooks/usePresence";
import { TAB_SWIPE_EASE, tabSwipeCommits } from "../hooks/tabSwipeShared";
import { haptic } from "../utils/haptics";
import { prefersReducedMotion } from "../utils/scroll";
import { XIcon } from "./Icons";

export const DRAWER_EXIT_MS = 320;
const FALLBACK_WIDTH = 320;
const LOCK_PX = 10;
const SCRIM_OPACITY = 0.55;

export interface DrawerHandle {
  /**
   * Follow a finger that is pulling the drawer open from outside it (a swipe
   * right on the chat): `dx` is how far it has travelled.
   */
  dragTo: (dx: number) => void;
}

/**
 * A panel that slides in from the left, over a dimmed page.
 *
 * It opens from a button, or follows a finger from wherever the swipe began
 * (`peeking` mounts it closed while that finger decides). Swiping it left
 * closes it, as does the scrim, the close button or Escape. Rendered into
 * `document.body` for the same reason as `Sheet`: nothing transformed above
 * it may re-anchor a fixed panel. With Reduce Motion it appears and goes
 * without sliding.
 */
export const Drawer = memo(
  forwardRef<
    DrawerHandle,
    {
      open: boolean;
      peeking?: boolean;
      onClose: () => void;
      title: ReactNode;
      closeLabel?: string;
      children: ReactNode;
      /** Pinned under the scrolling list. */
      footer?: ReactNode;
    }
  >(function Drawer({ open, peeking = false, onClose, title, closeLabel, children, footer }, ref) {
  const { t } = useTranslation();
  const titleId = useId();
  const present = open || peeking;
  const { mounted, leaving } = usePresence(present, DRAWER_EXIT_MS);
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const openClearCleanupRef = useRef<(() => void) | null>(null);
  // Where a finger last put the panel, in px from fully closed. While set,
  // the next settle starts from there rather than from the closed edge.
  const draggedRef = useRef<number | null>(null);
  const dragWidthRef = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const drag = useRef<{
    x: number;
    y: number;
    t: number;
    id: number;
    locked: boolean;
    dx: number;
  } | null>(null);

  useModalDialog({ open, onClose, panelRef });

  const width = useCallback(() => panelRef.current?.offsetWidth || FALLBACK_WIDTH, []);

  const getDragWidth = useCallback(() => {
    if (dragWidthRef.current !== null) return dragWidthRef.current;
    const measured = panelRef.current?.offsetWidth;
    if (measured && measured > 0) {
      dragWidthRef.current = measured;
      return measured;
    }
    return FALLBACK_WIDTH;
  }, []);

  const cancelDragFrame = useCallback(() => {
    if (dragRafRef.current !== null) {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(dragRafRef.current);
      } else if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(dragRafRef.current);
      }
      dragRafRef.current = null;
    }
  }, []);

  const cancelOpenTransformClear = useCallback(() => {
    openClearCleanupRef.current?.();
    openClearCleanupRef.current = null;
  }, []);

  const scheduleOpenTransformClear = useCallback(() => {
    cancelOpenTransformClear();
    const panel = panelRef.current;
    if (!panel) return;
    const applySettled = () => {
      cancelOpenTransformClear();
      const currentPanel = panelRef.current;
      if (!currentPanel || !openRef.current || drag.current) return;
      currentPanel.style.transition = "";
      currentPanel.style.transform = "none";
    };
    if (prefersReducedMotion()) {
      applySettled();
      return;
    }
    const onEnd = (event: Event) => {
      const te = event as TransitionEvent;
      if (te.target !== panel) return;
      if (te.propertyName && te.propertyName !== "transform") return;
      applySettled();
    };
    panel.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(applySettled, DRAWER_EXIT_MS + 80);
    openClearCleanupRef.current = () => {
      panel.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [cancelOpenTransformClear]);

  useEffect(
    () => () => {
      cancelDragFrame();
      cancelOpenTransformClear();
      dragWidthRef.current = null;
    },
    [cancelDragFrame, cancelOpenTransformClear],
  );

  const place = useCallback(
    (openPx: number, animate: boolean, panelWidth?: number) => {
      cancelOpenTransformClear();
      const panel = panelRef.current;
      const scrim = scrimRef.current;
      const w = panelWidth ?? width();
      const px = Math.max(0, Math.min(w, openPx));
      const motion = animate && !prefersReducedMotion();
      if (panel) {
        panel.style.transition = motion ? `transform ${DRAWER_EXIT_MS}ms ${TAB_SWIPE_EASE}` : "none";
        panel.style.transform = `translate3d(${px - w}px, 0, 0)`;
      }
      if (scrim) {
        scrim.style.transition = motion ? `opacity ${DRAWER_EXIT_MS}ms ease` : "none";
        scrim.style.opacity = String((px / w) * SCRIM_OPACITY);
      }
    },
    [cancelOpenTransformClear, width],
  );

  const scheduleDragPlace = useCallback(() => {
    if (!panelRef.current || dragRafRef.current !== null) return;
    const flush = () => {
      dragRafRef.current = null;
      if (draggedRef.current !== null) {
        place(draggedRef.current, false, getDragWidth());
      }
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      dragRafRef.current = window.requestAnimationFrame(flush);
    } else if (typeof requestAnimationFrame === "function") {
      dragRafRef.current = requestAnimationFrame(flush);
    } else {
      flush();
    }
  }, [getDragWidth, place]);

  useImperativeHandle(
    ref,
    () => ({
      dragTo: (dx: number) => {
        draggedRef.current = Math.max(0, dx);
        scheduleDragPlace();
      },
    }),
    [scheduleDragPlace],
  );

  // Settle wherever the props say, starting from the finger if one was there.
  useLayoutEffect(() => {
    cancelDragFrame();
    if (!mounted) {
      dragWidthRef.current = null;
      return;
    }
    if (open) {
      const w = dragWidthRef.current ?? width();
      if (draggedRef.current === null) {
        place(0, false, w);
        void panelRef.current?.offsetWidth;
      }
      place(w, true, w);
      scheduleOpenTransformClear();
    } else if (peeking && present) {
      place(draggedRef.current ?? 0, false, getDragWidth());
      return;
    } else {
      const w = dragWidthRef.current ?? width();
      place(draggedRef.current ?? w, false, w);
      void panelRef.current?.offsetWidth;
      place(0, true, w);
    }
    draggedRef.current = null;
    dragWidthRef.current = null;
    return () => {
      cancelDragFrame();
      cancelOpenTransformClear();
    };
  }, [
    open,
    peeking,
    present,
    mounted,
    cancelDragFrame,
    cancelOpenTransformClear,
    getDragWidth,
    place,
    scheduleOpenTransformClear,
    width,
  ]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!open || event.pointerType === "mouse") return;
    dragWidthRef.current = null;
    drag.current = {
      x: event.clientX,
      y: event.clientY,
      t: performance.now(),
      id: event.pointerId,
      locked: false,
      dx: 0,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (!d.locked) {
      if (Math.abs(dx) < LOCK_PX && Math.abs(dy) < LOCK_PX) return;
      if (Math.abs(dy) >= Math.abs(dx) || dx > 0) {
        drag.current = null; // a scroll, or a push the wrong way
        dragWidthRef.current = null;
        return;
      }
      d.locked = true;
      cancelOpenTransformClear();
      try {
        event.currentTarget.setPointerCapture(d.id);
      } catch {
        // The pointer may already be gone; the drag still works without it.
      }
    }
    const w = getDragWidth();
    d.dx = Math.min(0, dx);
    draggedRef.current = w + d.dx;
    scheduleDragPlace();
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    cancelDragFrame();
    const cachedWidth = dragWidthRef.current;
    dragWidthRef.current = null;
    if (!d || !d.locked) return;
    const w = cachedWidth ?? width();
    if (tabSwipeCommits(d.dx, performance.now() - d.t, w)) {
      haptic();
      onClose();
      return;
    }
    place(w, true, w);
    draggedRef.current = null;
    scheduleOpenTransformClear();
  };

  if (!mounted || typeof document === "undefined") return null;
  const interactive = open && !leaving;

  return createPortal(
    <div className={`fixed inset-0 z-[60] ${interactive ? "" : "pointer-events-none"}`}>
      <div
        ref={scrimRef}
        aria-hidden="true"
        onClick={interactive ? onClose : undefined}
        className="absolute inset-0 bg-black"
        style={{ opacity: 0 }}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-hidden={open || leaving ? undefined : "true"}
        aria-labelledby={titleId}
        tabIndex={-1}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="absolute inset-y-0 left-0 flex w-[min(320px,86vw)] touch-pan-y flex-col border-r border-sep bg-surface-solid shadow-[10px_0_40px_rgb(0_0_0/0.45)] outline-none"
        style={{
          transform: "translate3d(-100%, 0, 0)",
          paddingTop: "calc(var(--safe-top) + 12px)",
          paddingBottom: "max(var(--safe-bottom), 16px)",
          paddingLeft: "var(--safe-left)",
        }}
      >
        <div className="flex min-h-[52px] shrink-0 items-center gap-3 px-4">
          <h2 id={titleId} className="min-w-0 flex-1 text-title2 font-bold text-label">
            {title}
          </h2>
          <button
            type="button"
            onClick={interactive ? onClose : undefined}
            aria-label={closeLabel ?? t("common.close")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-fill-2 text-label transition-transform active:scale-90"
          >
            <XIcon className="h-[18px] w-[18px]" />
          </button>
        </div>
        <div className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-3 pb-3 pt-2">
          {children}
        </div>
        {footer && <div className="shrink-0 px-4 pt-1">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
  }),
);
