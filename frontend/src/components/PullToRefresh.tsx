import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import {
  claimGestureLock,
  getGestureLock,
  PULL_AXIS_LOCK_PX,
  releaseGestureLock,
  resetGestureLock,
  resolvePullAxis,
  type PullAxis,
} from "../utils/gestureLock";
import { haptic } from "../utils/haptics";
import { isModalOpen, isTouchDevice } from "../utils/platform";
import { ArrowDownIcon, PulseDots } from "./Icons";

export { PULL_AXIS_LOCK_PX, resolvePullAxis, type PullAxis };

const THRESHOLD = 64; // px of (damped) pull that arms a refresh
const MAX_PULL = 110;
const MIN_SPIN_MS = 600; // long enough to register as "it did something"

type PullPhase = "idle" | "armed" | "refreshing";

export interface AttachPullToRefreshOptions {
  scroller: HTMLElement;
  getIndicator: () => HTMLDivElement | null;
  getArrow: () => HTMLSpanElement | null;
  onRefresh: () => Promise<unknown>;
  setPhase: (phase: PullPhase) => void;
  /** Called as a touch that could become a pull begins. */
  onPullStart?: () => void;
}

/**
 * Where the indicator sits: just under the page's bar. A status banner pushes
 * the scroller down and takes over the status-bar inset, so the scroller's own
 * top already includes both; without one the scroller starts at the screen's
 * edge and the inset is the page bar's.
 */
export function pullIndicatorTop(scrollerTop: number): string {
  return `calc(max(var(--safe-top), ${Math.max(0, Math.round(scrollerTop))}px) + 58px)`;
}

export function attachPullToRefresh({
  scroller,
  getIndicator,
  getArrow,
  onRefresh,
  setPhase,
  onPullStart,
}: AttachPullToRefreshOptions): () => void {
  let startX: number | null = null;
  let startY: number | null = null;
  let axis: PullAxis = "rejected";
  let armed = false;
  let current = 0;
  let busy = false;
  let rafId: number | null = null;

  const applyVisual = (pullPx: number, isRefreshing: boolean) => {
    const el = getIndicator();
    if (!el) return;
    const visible = isRefreshing || pullPx > 4;
    const progress = isRefreshing ? 1 : Math.min(1, pullPx / THRESHOLD);
    el.style.opacity = visible ? String(progress) : "0";
    el.style.transform = visible
      ? `translateY(${isRefreshing ? 0 : (progress - 1) * 16}px) scale(${0.7 + progress * 0.3})`
      : "translateY(-16px) scale(0.7)";
    el.style.transition = isRefreshing || !visible ? "transform 0.3s, opacity 0.3s" : "none";
    const arrow = getArrow();
    if (arrow) {
      arrow.style.transform = progress >= 1 ? "rotate(180deg)" : "none";
    }
  };

  const scheduleVisual = (isRefreshing: boolean) => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      applyVisual(current, isRefreshing);
    });
  };

  const clearRaf = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const resetPull = () => {
    startX = startY = null;
    axis = "rejected";
    armed = false;
    current = 0;
    clearRaf();
    applyVisual(0, false);
    setPhase("idle");
  };

  const onStart = (event: TouchEvent) => {
    resetGestureLock();
    if (event.touches.length !== 1) {
      if (startY !== null || axis === "vertical" || armed || current > 0) resetPull();
      return;
    }
    startX = startY = null;
    axis = "rejected";
    if (busy || scroller.scrollTop > 0 || isModalOpen()) return;
    const touch = event.touches[0];
    startX = touch.clientX;
    startY = touch.clientY;
    axis = "pending";
    armed = false;
    onPullStart?.();
  };

  const onMove = (event: TouchEvent) => {
    if (startX === null || startY === null || axis === "rejected") return;
    if (event.defaultPrevented || getGestureLock() === "horizontal") {
      if (axis === "vertical") releaseGestureLock("vertical");
      return resetPull();
    }
    const touch = event.touches[0];
    if (!touch) return;
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;

    if (axis === "pending") {
      if (scroller.scrollTop > 0) return resetPull();
      axis = resolvePullAxis(axis, dx, dy);
      if (axis === "pending") return;
      if (axis === "rejected" || !claimGestureLock("vertical")) return resetPull();
    }

    if (scroller.scrollTop > 0 || dy <= 0) {
      if (current) {
        current = 0;
        scheduleVisual(false);
      }
      if (armed) {
        armed = false;
        setPhase("idle");
      }
      return;
    }
    current = Math.min(MAX_PULL, dy * 0.5);
    scheduleVisual(false);
    if (current >= THRESHOLD && !armed) {
      armed = true;
      setPhase("armed");
      haptic();
    } else if (current < THRESHOLD && armed) {
      armed = false;
      setPhase("idle");
    }
  };

  const onEnd = async () => {
    releaseGestureLock("vertical");
    if (startY === null) return;
    startX = startY = null;
    axis = "rejected";
    if (!armed && current === 0 && rafId === null) return;
    if (armed) {
      armed = false;
      busy = true;
      setPhase("refreshing");
      applyVisual(THRESHOLD, true);
      const started = performance.now();
      try {
        await onRefresh();
      } catch {
        /* the page shows its own error state */
      }
      const remaining = MIN_SPIN_MS - (performance.now() - started);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      busy = false;
    }
    resetPull();
  };

  const onCancel = () => {
    releaseGestureLock("vertical");
    if (startY === null && axis !== "vertical" && !armed && current === 0) return;
    resetPull();
  };

  const listeners: ReadonlyArray<[keyof HTMLElementEventMap, EventListener]> = [
    ["touchstart", onStart as EventListener],
    ["touchmove", onMove as EventListener],
    ["touchend", onEnd as EventListener],
    ["touchcancel", onCancel as EventListener],
  ];
  for (const [type, handler] of listeners) {
    scroller.addEventListener(type, handler, { passive: true });
  }
  return () => {
    releaseGestureLock("vertical");
    clearRaf();
    for (const [type, handler] of listeners) {
      scroller.removeEventListener(type, handler);
    }
  };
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
  const { t } = useTranslation();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLSpanElement>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const [phase, setPhase] = useState<PullPhase>("idle");
  const [top, setTop] = useState(() => pullIndicatorTop(0));

  useEffect(() => {
    if (!isTouchDevice()) return;
    const scroller = anchorRef.current?.closest<HTMLElement>(".overflow-y-auto");
    if (!scroller) return;

    const place = () => setTop(pullIndicatorTop(scroller.getBoundingClientRect().top));
    place();
    // A banner arriving, wrapping or leaving resizes the scroller, including
    // while a refresh is showing.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(scroller);

    const detach = attachPullToRefresh({
      scroller,
      getIndicator: () => indicatorRef.current,
      getArrow: () => arrowRef.current,
      onRefresh: () => onRefreshRef.current(),
      setPhase,
      onPullStart: place,
    });
    return () => {
      observer?.disconnect();
      detach();
    };
  }, []);

  const refreshing = phase === "refreshing";
  const statusText =
    phase === "refreshing"
      ? t("common.pullRefreshing", { defaultValue: "Refreshing…" })
      : phase === "armed"
        ? t("common.pullReleaseToRefresh", { defaultValue: "Release to refresh" })
        : "";

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" className="hidden" />
      {typeof document !== "undefined" &&
        createPortal(
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="pointer-events-none fixed inset-x-0 z-50 flex justify-center"
            style={{ top }}
          >
            <span className="sr-only">{statusText}</span>
            <div
              ref={indicatorRef}
              aria-hidden="true"
              data-armed={phase === "armed" || refreshing ? "true" : undefined}
              className="glass ptr-pill"
              style={{
                opacity: 0,
                transform: "translateY(-16px) scale(0.7)",
              }}
            >
              {refreshing ? (
                <PulseDots className="text-accent-text" />
              ) : (
                <span ref={arrowRef} className="transition-transform duration-300 ease-spring">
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
