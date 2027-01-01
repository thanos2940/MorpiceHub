import { useCallback, useEffect, useRef, type RefObject } from "react";

import { FOCUSABLE_SELECTOR } from "../utils/focusable";

export type FocusableTarget =
  | HTMLElement
  | { focus: (options?: FocusOptions) => void }
  | null
  | undefined;

export type FocusTargetResolver =
  | FocusableTarget
  | RefObject<FocusableTarget>
  | (() => FocusableTarget);

export interface ScheduleFocusOptions {
  /** Fall back to `#main-content` when no explicit target is connected. Defaults to `true`. */
  fallbackToMain?: boolean;
  /**
   * Explicitly mark this transfer as user-initiated even if `captureTrigger()`
   * was not called beforehand.
   */
  userInitiated?: boolean;
  /**
   * Allow moving focus when `document.activeElement` dropped to `document.body`
   * (or `document.documentElement` / `null`) even without a prior `captureTrigger()`,
   * e.g. when an async phase completes and unmounts the previously focused control.
   */
  allowFocusLost?: boolean;
}

function resolveFocusTarget(source: FocusTargetResolver): FocusableTarget {
  if (typeof source === "function") {
    return source();
  }
  if (source && typeof source === "object" && "current" in source) {
    return source.current;
  }
  return source;
}

function isTargetFocusable(target: FocusableTarget): target is NonNullable<FocusableTarget> {
  if (!target || typeof target.focus !== "function") return false;
  if ("isConnected" in target) {
    if (!target.isConnected) return false;
    if ("disabled" in target && Boolean((target as HTMLButtonElement).disabled)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when browser focus has dropped to `document.body`,
 * `document.documentElement`, or `null` (typically after an active control unmounts).
 */
export function isFocusLost(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement;
}

/**
 * Focuses the first connected, enabled target in `targets` using
 * `focus({ preventScroll: true })`, falling back to `#main-content`
 * (matching `useModalDialog.ts`).
 */
export function focusTargetWithFallback(
  targets: FocusTargetResolver | FocusTargetResolver[],
  options?: { fallbackToMain?: boolean },
): boolean {
  const list = Array.isArray(targets) ? targets : [targets];
  for (const source of list) {
    const resolved = resolveFocusTarget(source);
    if (isTargetFocusable(resolved)) {
      resolved.focus({ preventScroll: true });
      return true;
    }
  }

  if (options?.fallbackToMain !== false && typeof document !== "undefined") {
    const main = document.getElementById("main-content") as HTMLElement | null;
    if (main && typeof main.focus === "function" && main.isConnected !== false) {
      main.focus({ preventScroll: true });
      return true;
    }
  }

  return false;
}

/**
 * Finds the next visible focusable element following `el` in DOM order.
 * Useful when an inline card or banner unmounts and focus should advance
 * naturally to the following interactive control.
 */
export function findNextFocusableSibling(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;

  const isVisibleFocusable = (node: HTMLElement): boolean =>
    node.isConnected !== false &&
    !(node as HTMLButtonElement).disabled &&
    (typeof node.getClientRects !== "function" || node.getClientRects().length > 0);

  const searchSiblings = (start: Element | null): HTMLElement | null => {
    let sibling = start?.nextElementSibling ?? null;
    while (sibling) {
      if (sibling instanceof HTMLElement) {
        if (
          typeof sibling.matches === "function" &&
          sibling.matches(FOCUSABLE_SELECTOR) &&
          isVisibleFocusable(sibling)
        ) {
          return sibling;
        }
        if (typeof sibling.querySelectorAll === "function") {
          const matches = sibling.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
          for (const candidate of Array.from(matches)) {
            if (isVisibleFocusable(candidate)) {
              return candidate;
            }
          }
        }
      }
      sibling = sibling.nextElementSibling;
    }
    return null;
  };

  const direct = searchSiblings(el);
  if (direct) return direct;

  // If the unmounting element is the sole child of a layout wrapper (e.g. a
  // spacing div around NotifyPrompt), inspect siblings after that wrapper.
  if (el.parentElement && el.parentElement.children.length === 1) {
    return searchSiblings(el.parentElement);
  }

  return null;
}

/**
 * The card after (or else before) the one holding `control`, for moving focus
 * when that card is about to leave its list. Cards take focus through
 * `tabIndex={-1}`: landing on the card itself, not on a control inside it,
 * avoids opening the keyboard or arming the next card's action.
 */
export function findNeighborCard(control: HTMLElement | null): HTMLElement | null {
  const card = control?.closest("article");
  return (card?.nextElementSibling ?? card?.previousElementSibling ?? null) as HTMLElement | null;
}

/**
 * Shared transition-focus hook for dynamic view changes that unmount or swap
 * the currently focused control.
 *
 * Captures the active trigger before a state change and moves focus after
 * render via `requestAnimationFrame` with `preventScroll: true`, guarding
 * against stealing focus on initial load, deep links, background polling, or
 * when the user has already moved focus to another control.
 */
export function useTransitionFocus() {
  const triggerRef = useRef<HTMLElement | null>(null);
  const userInitiatedRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  const cancelScheduledFocus = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const captureTrigger = useCallback((explicitTrigger?: HTMLElement | null): HTMLElement | null => {
    const active =
      explicitTrigger ??
      (typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null);
    triggerRef.current = active;
    userInitiatedRef.current = true;
    return active;
  }, []);

  const scheduleFocus = useCallback(
    (
      targets: FocusTargetResolver | FocusTargetResolver[],
      options?: ScheduleFocusOptions,
    ) => {
      cancelScheduledFocus();
      if (typeof requestAnimationFrame !== "function") return;

      const wasUserInitiated = options?.userInitiated ?? userInitiatedRef.current;
      const allowFocusLost = options?.allowFocusLost ?? false;
      const capturedTrigger = triggerRef.current;

      userInitiatedRef.current = false;
      triggerRef.current = null;

      if (!wasUserInitiated && !allowFocusLost) {
        return;
      }

      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (typeof document === "undefined") return;

        const active = document.activeElement as HTMLElement | null;
        const lost = isFocusLost();
        const stillOnTrigger = Boolean(capturedTrigger && active === capturedTrigger);
        const triggerDisconnected = Boolean(capturedTrigger && !capturedTrigger.isConnected);

        if (wasUserInitiated) {
          // If the user explicitly moved focus to a different connected control
          // while an async transition was in flight, do not yank focus away.
          if (!lost && !stillOnTrigger && !triggerDisconnected) {
            return;
          }
          if (!lost && !stillOnTrigger && active && active.isConnected !== false) {
            return;
          }
        } else if (!lost && !stillOnTrigger) {
          return;
        }

        focusTargetWithFallback(targets, { fallbackToMain: options?.fallbackToMain });
      });
    },
    [cancelScheduledFocus],
  );

  const restoreTrigger = useCallback(
    (
      fallbacks?: FocusTargetResolver | FocusTargetResolver[],
      options?: ScheduleFocusOptions,
    ) => {
      const fallbackList = fallbacks
        ? Array.isArray(fallbacks)
          ? fallbacks
          : [fallbacks]
        : [];
      scheduleFocus([triggerRef.current, ...fallbackList], options);
    },
    [scheduleFocus],
  );

  const clearPendingTransition = useCallback(() => {
    userInitiatedRef.current = false;
    triggerRef.current = null;
    cancelScheduledFocus();
  }, [cancelScheduledFocus]);

  useEffect(() => cancelScheduledFocus, [cancelScheduledFocus]);

  return {
    captureTrigger,
    scheduleFocus,
    restoreTrigger,
    cancelScheduledFocus,
    clearPendingTransition,
    triggerRef,
  };
}
