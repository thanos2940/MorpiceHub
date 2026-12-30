import { useEffect, useRef, type RefObject } from "react";

import { FOCUSABLE_SELECTOR } from "../utils/focusable";

export { FOCUSABLE_SELECTOR };

const activeModalStack: symbol[] = [];

/**
 * Shared modal dialog primitive managing:
 * - A module-level reference-counted `#root` `inert` lock (so overlapping
 *   modals keep the background inert until the last modal closes)
 * - Topmost-modal `Escape` dismissal
 * - `Tab` / `Shift+Tab` focus trapping inside `panelRef`
 * - Initial focus placement on the dialog panel and focus restoration on close
 */
export function useModalDialog({
  open,
  onClose,
  panelRef,
}: {
  open: boolean;
  onClose: () => void;
  panelRef: RefObject<HTMLElement>;
}): void {
  // Callers pass inline arrows; reading through a ref keeps the effect from
  // re-running (and yanking focus) on every parent render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    const token = Symbol("modal-dialog");
    const rootEl = document.getElementById("root") as (HTMLElement & { inert: boolean }) | null;

    // Capture the previously focused element BEFORE marking `#root` inert,
    // because setting `inert = true` immediately blurs focused descendants.
    restoreFocusRef.current = document.activeElement as HTMLElement | null;

    activeModalStack.push(token);
    if (rootEl && activeModalStack.length === 1) {
      rootEl.inert = true;
    }

    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));

    const onKeyDown = (event: KeyboardEvent) => {
      // Only the topmost open modal should intercept keyboard navigation.
      if (activeModalStack[activeModalStack.length - 1] !== token) return;

      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;

      const isVisibleFocusable = (el: HTMLElement) => el.getClientRects().length > 0;
      const panelFocusable = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter(isVisibleFocusable);
      const toastRegions = Array.from(
        document.querySelectorAll<HTMLElement>('[data-toast-region="true"]'),
      );
      const seen = new Set<HTMLElement>(panelFocusable);
      const toastFocusable: HTMLElement[] = [];
      for (const region of toastRegions) {
        for (const el of Array.from(region.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))) {
          if (!seen.has(el) && isVisibleFocusable(el)) {
            seen.add(el);
            toastFocusable.push(el);
          }
        }
      }

      const focusable =
        toastFocusable.length > 0 ? [...panelFocusable, ...toastFocusable] : panelFocusable;
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inPanel = Boolean(active && panel.contains(active));
      const inToast = Boolean(
        active && toastRegions.some((region) => region.contains(active)),
      );
      const currentIndex = active ? focusable.indexOf(active) : -1;

      if (toastFocusable.length > 0) {
        event.preventDefault();
        if (event.shiftKey) {
          const prevIndex =
            currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1;
          focusable[prevIndex].focus();
        } else {
          const nextIndex =
            currentIndex === -1 || currentIndex >= focusable.length - 1
              ? 0
              : currentIndex + 1;
          focusable[nextIndex].focus();
        }
        return;
      }

      if (event.shiftKey && (active === first || active === panel || (!inPanel && !inToast))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || (!inPanel && !inToast))) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);

      const idx = activeModalStack.lastIndexOf(token);
      if (idx !== -1) {
        activeModalStack.splice(idx, 1);
      }
      // Clear `#root` inert before restoring focus — browsers ignore `.focus()`
      // calls targeting elements inside an inert subtree.
      if (rootEl && activeModalStack.length === 0) {
        rootEl.inert = false;
      }
      const restoreTarget = restoreFocusRef.current;
      const canRestore =
        Boolean(restoreTarget?.isConnected) &&
        !restoreTarget?.closest?.("[inert], [hidden]");
      if (canRestore) {
        restoreTarget?.focus?.({ preventScroll: true });
      } else {
        (document.getElementById("main-content") as HTMLElement | null)?.focus?.({
          preventScroll: true,
        });
      }
    };
  }, [open, panelRef]);
}
