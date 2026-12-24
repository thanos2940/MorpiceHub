import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from "react";

import {
  claimGestureLock,
  getGestureLock,
  releaseGestureLock,
  resetGestureLock,
} from "../utils/gestureLock";
import { haptic } from "../utils/haptics";
import { isModalOpen, isTouchDevice } from "../utils/platform";
import { prefersReducedMotion } from "../utils/scroll";
import { SWIPE_BACK_EDGE_PX } from "./useSwipeBack";

/** A quarter of the screen commits, as does a quick flick past 40 px. */
export const TAB_SWIPE_COMMIT_FRACTION = 0.25;
export const TAB_SWIPE_COMMIT_VELOCITY = 0.45; // px per ms
/** Movement before the gesture picks a direction; vertical wins ties. */
export const TAB_SWIPE_LOCK_PX = 10;
/** Starts this close to a screen edge belong to the system/iOS back gesture. */
export const TAB_SWIPE_EDGE_PX = SWIPE_BACK_EDGE_PX + 2;
/** Past the last tab the page only gives a little, so the end is felt. */
const RUBBER_BAND = 0.3;
/** The prototype's pager curve: quick off the mark, long soft landing. */
export const TAB_SWIPE_EASE = "cubic-bezier(0.22, 0.9, 0.24, 1)";
const SETTLE_MS = 380;
/** Longest a committed swipe waits for the next tab before settling anyway. */
const COMMIT_HOLD_MS = 300;

/**
 * What swiping right on the first tab does instead of moving to a tab that
 * isn't there. The chat registers one that pulls out its History drawer.
 */
export interface TabSwipeLeadingHandler {
  start: () => void;
  move: (dx: number) => void;
  end: (commit: boolean) => void;
}

export interface TabSwipeLeadingRegistry {
  current: TabSwipeLeadingHandler | null;
}

export const TabSwipeLeadingContext = createContext<TabSwipeLeadingRegistry | null>(null);

/** Registers the first tab's swipe-right handler while `handler` is set. */
export function useTabSwipeLeading(handler: TabSwipeLeadingHandler | null): void {
  const registry = useContext(TabSwipeLeadingContext);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = Boolean(handler);

  useEffect(() => {
    if (!registry || !enabled) return;
    const proxy: TabSwipeLeadingHandler = {
      start: () => handlerRef.current?.start(),
      move: (dx) => handlerRef.current?.move(dx),
      end: (commit) => handlerRef.current?.end(commit),
    };
    registry.current = proxy;
    return () => {
      if (registry.current === proxy) registry.current = null;
    };
  }, [registry, enabled]);
}

/**
 * Text fields, sliders, an open swipe row and anything that scrolls sideways
 * keep their drags. A closed swipe row shares: left is its own (it reveals
 * the row's action), right still goes to the previous tab.
 */
const IGNORE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="slider"], [data-swipe-row="open"], [data-no-tab-swipe]';
const SWIPE_ROW_SELECTOR = "[data-swipe-row]";

function scrollsSideways(target: Element | null, boundary: Element): boolean {
  let el: Element | null = target;
  while (el && el !== boundary) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) {
      const overflowX = window.getComputedStyle(el).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    el = el.parentElement;
  }
  return false;
}

export function shouldIgnoreTabSwipeStart(target: EventTarget | null, boundary: Element): boolean {
  if (!(target instanceof Element) || !boundary.contains(target)) return true;
  return Boolean(target.closest(IGNORE_SELECTOR));
}

/** Whether the user currently has a non-collapsed text selection. */
export function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return false;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  if (typeof selection.rangeCount === "number") {
    return selection.rangeCount > 0;
  }
  return selection.toString().length > 0;
}

/** Whether a release at `dx` after `ms` milliseconds moves on. */
export function tabSwipeCommits(dx: number, ms: number, width: number): boolean {
  const distance = Math.abs(dx);
  const velocity = distance / Math.max(1, ms);
  return (
    distance > width * TAB_SWIPE_COMMIT_FRACTION ||
    (distance > 40 && velocity > TAB_SWIPE_COMMIT_VELOCITY)
  );
}

export interface TabSwipeState {
  routes: readonly string[];
  index: number;
  navigate: (to: string) => void;
  prefetch?: (to: string) => void;
}

export interface AttachTabSwipeOptions {
  main: HTMLElement;
  getPill: () => HTMLElement | null;
  getState: () => TabSwipeState;
  leading: MutableRefObject<TabSwipeLeadingHandler | null>;
}

export function attachTabSwipe({
  main,
  getPill,
  getState,
  leading,
}: AttachTabSwipeOptions): () => void {
  if (!isTouchDevice()) return () => {};

  const narrow = window.matchMedia("(max-width: 1023px)");

  type Mode = "pending" | "pager" | "leading" | "done";
  let g: {
    x: number;
    y: number;
    t: number;
    target: Element;
    mode: Mode;
    /** Began on a swipe row, which owns swipes to the left. */
    onRow: boolean;
    dx: number;
    width: number;
    pillTransform: string;
  } | null = null;

  let cachedWidth = 0;
  let resizeObserver: ResizeObserver | null = null;
  let activeAnimation: Animation | null = null;
  let pendingSettleRaf: number | null = null;
  let listenersAttached = false;

  const clearPendingSettle = () => {
    if (pendingSettleRaf !== null) {
      window.cancelAnimationFrame(pendingSettleRaf);
      pendingSettleRaf = null;
      main.style.transform = "";
    }
    if (activeAnimation) {
      const anim = activeAnimation;
      activeAnimation = null;
      anim.cancel();
    }
    main.style.transition = "";
  };

  const pillAt = (position: number) => {
    const el = getPill();
    if (!el) return;
    el.style.transition = "none";
    el.style.transform = `translate3d(${position * 100}%, 0, 0)`;
  };

  const releasePill = (restore: string | null) => {
    const el = getPill();
    if (!el) return;
    el.style.transition = "";
    if (restore !== null) el.style.transform = restore;
  };

  const settleMain = (from: number | null) => {
    clearPendingSettle();
    main.style.transition = "";
    main.style.transform = "";
    if (from === null || prefersReducedMotion() || typeof main.animate !== "function") {
      return;
    }
    const animation = main.animate(
      [
        { transform: `translate3d(${from}px, 0, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: SETTLE_MS,
        easing: TAB_SWIPE_EASE,
      },
    );
    activeAnimation = animation;
    const clearIfCurrent = () => {
      if (activeAnimation === animation) activeAnimation = null;
    };
    if (typeof animation.addEventListener === "function") {
      animation.addEventListener("finish", clearIfCurrent, { once: true });
      animation.addEventListener("cancel", clearIfCurrent, { once: true });
    } else {
      animation.onfinish = clearIfCurrent;
      animation.oncancel = clearIfCurrent;
    }
  };

  const onCancel = () => {
    releaseGestureLock("horizontal");
    const gesture = g;
    g = null;
    if (!gesture || gesture.mode === "pending" || gesture.mode === "done") return;
    if (gesture.mode === "leading") {
      leading.current?.end(false);
      return;
    }
    releasePill(gesture.pillTransform);
    settleMain(main.style.transform ? parseOffset(main.style.transform) : null);
  };

  const onStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) {
      resetGestureLock();
      if (g) onCancel();
      return;
    }
    resetGestureLock();
    const touch = event.touches[0];
    if (
      touch.clientX < TAB_SWIPE_EDGE_PX ||
      touch.clientX > window.innerWidth - TAB_SWIPE_EDGE_PX
    ) {
      return;
    }
    if (shouldIgnoreTabSwipeStart(event.target, main)) return;
    clearPendingSettle();
    const target = event.target as Element;
    g = {
      x: touch.clientX,
      y: touch.clientY,
      t: performance.now(),
      target,
      mode: "pending",
      onRow: Boolean(target.closest(SWIPE_ROW_SELECTOR)),
      dx: 0,
      width: 0,
      pillTransform: "",
    };
  };

  const onMove = (event: TouchEvent) => {
    if (!g || g.mode === "done") return;
    if (getGestureLock() === "vertical") {
      if (g.mode === "pending") g = null;
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    const dx = touch.clientX - g.x;
    const dy = touch.clientY - g.y;
    const { routes: tabs, index: at, prefetch: warm } = getState();

    if (g.mode === "pending") {
      if (Math.abs(dx) < TAB_SWIPE_LOCK_PX && Math.abs(dy) < TAB_SWIPE_LOCK_PX) return;
      if (Math.abs(dy) >= Math.abs(dx) || (g.onRow && dx < 0)) {
        g = null; // a scroll, or a swipe row revealing its action
        return;
      }
      if (isModalOpen() || hasActiveTextSelection() || scrollsSideways(g.target, main)) {
        g = null;
        return;
      }
      if (!claimGestureLock("horizontal")) {
        g = null;
        return;
      }
      g.width = cachedWidth > 0 ? cachedWidth : main.clientWidth || window.innerWidth || 1;
      if (at === 0 && dx > 0 && leading.current) {
        g.mode = "leading";
        leading.current.start();
      } else {
        g.mode = "pager";
        g.pillTransform = getPill()?.style.transform ?? "";
        clearPendingSettle();
        main.style.transition = "none";
        const next = at + (dx < 0 ? 1 : -1);
        if (next >= 0 && next < tabs.length) warm?.(tabs[next]);
      }
    }

    // The swipe owns this touch now: without this, Android hands it to native
    // scrolling (which throttles touchmove) and iOS lets the list drift under it.
    if (event.cancelable) event.preventDefault();
    g.dx = dx;

    if (g.mode === "leading") {
      leading.current?.move(Math.max(0, dx));
      return;
    }

    const atStart = at === 0 && dx > 0;
    const atEnd = at === tabs.length - 1 && dx < 0;
    const offset = atStart || atEnd ? dx * RUBBER_BAND : dx;
    main.style.transform = `translate3d(${offset}px, 0, 0)`;
    const position = Math.max(0, Math.min(tabs.length - 1, at - offset / g.width));
    pillAt(position);
  };

  const onEnd = () => {
    releaseGestureLock("horizontal");
    const gesture = g;
    g = null;
    if (!gesture || gesture.mode === "pending" || gesture.mode === "done") return;
    const { routes: tabs, index: at, navigate: go } = getState();
    const elapsed = performance.now() - gesture.t;
    const commit = tabSwipeCommits(gesture.dx, elapsed, gesture.width);

    if (gesture.mode === "leading") {
      if (commit && gesture.dx > 0) haptic();
      leading.current?.end(commit && gesture.dx > 0);
      return;
    }

    const next = at + (gesture.dx < 0 ? 1 : -1);
    if (!commit || next < 0 || next >= tabs.length) {
      releasePill(gesture.pillTransform);
      settleMain(main.style.transform ? parseOffset(main.style.transform) : null);
      return;
    }

    haptic();
    // Navigation is a React transition, so the next tab lands a frame or more
    // from now. Until it does, hold the page where the next tab will slide in
    // from; letting go of it here would flash the old tab back at rest.
    go(tabs[next]);
    releasePill(null);
    const from = gesture.dx < 0 ? gesture.width + gesture.dx : gesture.dx - gesture.width;
    clearPendingSettle();
    main.style.transition = "";
    if (prefersReducedMotion()) {
      main.style.transform = "";
      return;
    }
    main.style.transform = `translate3d(${from}px, 0, 0)`;
    const heldSince = performance.now();
    const settleOnceShown = () => {
      const shown = getState().index === next;
      if (!shown && performance.now() - heldSince < COMMIT_HOLD_MS) {
        pendingSettleRaf = window.requestAnimationFrame(settleOnceShown);
        return;
      }
      pendingSettleRaf = null;
      settleMain(from);
    };
    pendingSettleRaf = window.requestAnimationFrame(settleOnceShown);
  };

  const attachListeners = () => {
    if (listenersAttached) return;
    listenersAttached = true;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect?.width;
        if (width && width > 0) cachedWidth = width;
      });
      resizeObserver.observe(main);
    }
    main.addEventListener("touchstart", onStart, { passive: true });
    main.addEventListener("touchmove", onMove, { passive: false });
    main.addEventListener("touchend", onEnd, { passive: true });
    main.addEventListener("touchcancel", onCancel, { passive: true });
  };

  const detachListeners = () => {
    if (!listenersAttached) return;
    listenersAttached = false;
    g = null;
    cachedWidth = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    clearPendingSettle();
    releaseGestureLock("horizontal");
    main.removeEventListener("touchstart", onStart);
    main.removeEventListener("touchmove", onMove);
    main.removeEventListener("touchend", onEnd);
    main.removeEventListener("touchcancel", onCancel);
    main.style.transition = "";
    main.style.transform = "";
  };

  const syncListeners = () => {
    if (narrow.matches) {
      attachListeners();
    } else {
      detachListeners();
    }
  };

  syncListeners();
  if (typeof narrow.addEventListener === "function") {
    narrow.addEventListener("change", syncListeners);
  } else if (typeof narrow.addListener === "function") {
    narrow.addListener(syncListeners);
  }

  return () => {
    if (typeof narrow.removeEventListener === "function") {
      narrow.removeEventListener("change", syncListeners);
    } else if (typeof narrow.removeListener === "function") {
      narrow.removeListener(syncListeners);
    }
    detachListeners();
  };
}

/**
 * Swipe left or right anywhere on a tab's first screen to move to the next
 * or previous tab, as in the gesture design.
 *
 * The page follows the finger and the tab bar's highlight slides with it.
 * Let go past a quarter of the screen (or with a flick) and the next tab
 * slides in from where a pager would have had it; anything less springs
 * back. On the first tab a swipe right goes to `leading` instead (the
 * chat's History drawer); past the last tab the page only gives a little.
 *
 * Touch only, phones and portrait tablets only (the desktop sidebar has no
 * tab bar to follow), and never while a sheet or dialog owns the screen.
 * Mostly-vertical drags are scrolls and are left alone. With Reduce Motion
 * the switch happens instantly, with the same haptic tick.
 */
export function useTabSwipe({
  mainRef,
  pillRef,
  routes,
  index,
  navigate,
  leading,
  prefetch,
}: {
  mainRef: RefObject<HTMLElement>;
  pillRef: RefObject<HTMLElement>;
  /** The tab roots in tab-bar order. */
  routes: readonly string[];
  /** Which root is on screen, or -1 when the screen is not a tab root. */
  index: number;
  navigate: (to: string) => void;
  leading: MutableRefObject<TabSwipeLeadingHandler | null>;
  prefetch?: (to: string) => void;
}): void {
  const stateRef = useRef({ routes, index, navigate, prefetch });
  stateRef.current = { routes, index, navigate, prefetch };
  const enabled = index >= 0;

  useEffect(() => {
    const main = mainRef.current;
    if (!enabled || !main) return;
    return attachTabSwipe({
      main,
      getPill: () => pillRef.current,
      getState: () => stateRef.current,
      leading,
    });
  }, [enabled, mainRef, pillRef, leading]);
}

function parseOffset(transform: string): number | null {
  const match = /translate3d\((-?[\d.]+)px/.exec(transform);
  return match ? Number(match[1]) : null;
}
