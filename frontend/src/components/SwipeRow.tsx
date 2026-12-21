import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";

import { haptic } from "../utils/haptics";

const ACTION_WIDTH = 96;
const HIDE_FALLBACK_MS = 400;

/**
 * A list row that slides left to reveal one destructive action, as in Mail
 * and Messages. Slide past halfway and it stays open so the user can tap
 * the revealed action explicitly; full swipes never auto-trigger the action.
 * Tapping an open row closes it.
 *
 * Touch and pen only — with a mouse the row keeps its own visible button,
 * because nobody drags a list row sideways with a mouse.
 */
export function SwipeRow({
  children,
  actionLabel,
  onAction,
  contentClassName = "",
  className = "",
}: {
  children: ReactNode;
  actionLabel: string;
  onAction: () => void;
  /** Must include an opaque background, so the action hides underneath. */
  contentClassName?: string;
  /** On the clipping frame, e.g. a card's corner radius. */
  className?: string;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [actionVisible, setActionVisible] = useState(false);
  const hideTimer = useRef<number | null>(null);
  const drag = useRef<{ x: number; y: number; base: number; active: boolean; dx: number } | null>(
    null,
  );
  const suppressClick = useRef(false);

  const clearHideTimer = () => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  useEffect(() => clearHideTimer, []);

  const settle = (toOpen: boolean) => {
    clearHideTimer();
    const el = contentRef.current;
    if (el) {
      el.style.transition = "transform 0.35s cubic-bezier(0.32, 0.72, 0, 1)";
      el.style.transform = toOpen ? `translate3d(${-ACTION_WIDTH}px, 0, 0)` : "";
    }
    setOpen(toOpen);
    if (toOpen) {
      setActionVisible(true);
    } else {
      hideTimer.current = window.setTimeout(() => {
        hideTimer.current = null;
        setActionVisible(false);
      }, HIDE_FALLBACK_MS);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse") return;
    drag.current = {
      x: event.clientX,
      y: event.clientY,
      base: open ? -ACTION_WIDTH : 0,
      active: false,
      dx: 0,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const el = contentRef.current;
    if (!d || !el) return;
    const mx = event.clientX - d.x;
    const my = event.clientY - d.y;
    if (!d.active) {
      if (Math.abs(my) > 8 && Math.abs(my) > Math.abs(mx)) {
        drag.current = null; // a scroll, not a swipe
        return;
      }
      if (Math.abs(mx) < 8) return;
      d.active = true;
      clearHideTimer();
      setActionVisible(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* capture is a nicety; the drag works without it */
      }
      el.style.transition = "none";
    }
    let x = d.base + mx;
    if (x > 0) x /= 4;
    if (x < -ACTION_WIDTH) x = -ACTION_WIDTH + (x + ACTION_WIDTH) / 2.5;
    d.dx = x;
    el.style.transform = `translate3d(${x}px, 0, 0)`;
  };

  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d || !d.active) return;
    suppressClick.current = true;
    const toOpen = d.dx < -ACTION_WIDTH / 2;
    if (toOpen && !open) haptic();
    settle(toOpen);
  };

  const showAction = open || actionVisible;

  return (
    <div data-swipe-row={open ? "open" : "closed"} className={`relative overflow-hidden ${className}`}>
      <button
        type="button"
        onClick={() => {
          settle(false);
          onAction();
        }}
        tabIndex={-1}
        aria-hidden="true"
        className={`absolute inset-y-0 right-0 flex items-center justify-center bg-danger text-subhead font-semibold text-danger-on${showAction ? "" : " invisible pointer-events-none"}`}
        style={{ width: ACTION_WIDTH }}
      >
        {actionLabel}
      </button>
      <div
        ref={contentRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onTransitionEnd={(event) => {
          if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
          if (!open && !drag.current?.active) {
            clearHideTimer();
            setActionVisible(false);
          }
        }}
        onClickCapture={(event) => {
          // A drag must not also count as a tap, and a tap on an open row
          // only closes it.
          if (suppressClick.current || open) {
            event.preventDefault();
            event.stopPropagation();
            suppressClick.current = false;
            if (open) settle(false);
          }
        }}
        className={`relative touch-pan-y ${contentClassName}`}
      >
        {children}
      </div>
    </div>
  );
}
