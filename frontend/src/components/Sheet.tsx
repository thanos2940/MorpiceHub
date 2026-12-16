import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { haptic } from "../utils/haptics";
import { AlertIcon, Spinner, XIcon } from "./Icons";

const EXIT_MS = 300;
const SNAP_BACK_FALLBACK_MS = 500;
const DISMISS_DISTANCE = 110;
const DISMISS_VELOCITY = 0.55; // px per ms
let activeSheetCount = 0;

/**
 * Bottom sheet on phones, centred card on wider screens.
 *
 * Rendered into `document.body` so no transformed or blurred ancestor can
 * re-anchor it: a `position: fixed` element inside anything with a
 * `transform` or `backdrop-filter` is positioned against that ancestor
 * instead of the screen.
 *
 * The grabber and header can be dragged down to dismiss, with the release
 * judged on distance *or* flick speed, as on iOS. A short drag springs back.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
  closeLabel,
  hideClose = false,
  role = "dialog",
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  /** Pinned under the scrolling body — primary actions go here. */
  footer?: ReactNode;
  closeLabel?: string;
  hideClose?: boolean;
  role?: "dialog" | "alertdialog";
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Callers pass inline arrows; reading through a ref keeps the focus effect
  // from re-running (and yanking focus) on every parent render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const drag = useRef<{ startY: number; lastY: number; lastT: number; velocity: number } | null>(
    null,
  );
  const snapBackCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      snapBackCleanupRef.current?.();
      snapBackCleanupRef.current = null;
    };
  }, []);

  // Keep the sheet mounted through its exit animation.
  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Mark the underlying app root inert while any modal sheet is open so
  // screen readers and keyboard focus stay contained inside the overlay.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const rootEl = document.getElementById("root") as (HTMLElement & { inert: boolean }) | null;
    activeSheetCount += 1;
    if (rootEl && activeSheetCount === 1) {
      rootEl.inert = true;
    }
    return () => {
      activeSheetCount = Math.max(0, activeSheetCount - 1);
      if (rootEl && activeSheetCount === 0) {
        rootEl.inert = false;
      }
    };
  }, [open]);

  // Focus moves into the sheet (not onto a field — that would raise the
  // keyboard uninvited) and returns to whatever opened it.
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      // Keep Tab inside the sheet: behind the backdrop is out of reach for a
      // finger, so it should be for a keyboard or VoiceOver user too.
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getClientRects().length > 0);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey);
      restoreFocusRef.current?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!mounted || typeof document === "undefined") return null;

  const isWide = () => window.matchMedia("(min-width: 640px)").matches;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (isWide() || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    const panel = panelRef.current;
    if (!panel) return;
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      startY: event.clientY,
      lastY: event.clientY,
      lastT: performance.now(),
      velocity: 0,
    };
    panel.style.transition = "none";
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const panel = panelRef.current;
    if (!state || !panel) return;
    const now = performance.now();
    const dy = event.clientY - state.startY;
    state.velocity = (event.clientY - state.lastY) / Math.max(1, now - state.lastT);
    state.lastY = event.clientY;
    state.lastT = now;
    // Pulling up past the resting point meets increasing resistance.
    const offset = dy > 0 ? dy : -Math.sqrt(-dy) * 2;
    panel.style.transform = `translateY(${offset}px)`;
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    if (!state || !panel) return;
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;
    const dy = event.clientY - state.startY;
    if (dy > DISMISS_DISTANCE || (dy > 20 && state.velocity > DISMISS_VELOCITY)) {
      // Hand the current offset to the exit animation so it continues from
      // under the finger instead of jumping back first.
      panel.style.setProperty("--sheet-drag", `${Math.max(0, dy)}px`);
      panel.style.transition = "";
      panel.style.transform = "";
      haptic();
      onClose();
      return;
    }
    if (dy === 0 || !panel.style.transform) {
      panel.style.transition = "";
      panel.style.transform = "";
      return;
    }
    const clearInlineStyles = () => {
      cleanup();
      panel.style.transform = "";
      panel.style.transition = "";
    };
    const onTransitionEnd = (ev: TransitionEvent) => {
      if (ev.target === panel && ev.propertyName === "transform") {
        clearInlineStyles();
      }
    };
    const fallbackTimer = window.setTimeout(clearInlineStyles, SNAP_BACK_FALLBACK_MS);
    const cleanup = () => {
      panel.removeEventListener("transitionend", onTransitionEnd);
      window.clearTimeout(fallbackTimer);
      if (snapBackCleanupRef.current === cleanup) {
        snapBackCleanupRef.current = null;
      }
    };
    snapBackCleanupRef.current = cleanup;
    panel.addEventListener("transitionend", onTransitionEnd);
    panel.style.transition = "transform 0.45s cubic-bezier(0.32, 0.72, 0, 1)";
    panel.style.transform = "translateY(0)";
  };

  const resolvedLabelledBy = ariaLabelledBy ?? (title ? titleId : undefined);
  const resolvedLabel = resolvedLabelledBy ? undefined : (ariaLabel ?? t("common.dialog", { defaultValue: "Dialog" }));

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-end justify-center sm:items-center sm:p-6">
      <div
        aria-hidden="true"
        onClick={onClose}
        className={`absolute inset-0 bg-black/55 ${closing ? "animate-fade-out" : "animate-fade-in"}`}
      />
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={resolvedLabelledBy}
        aria-label={resolvedLabel}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        className={[
          "sheet relative flex max-h-[calc(100dvh_-_var(--safe-top)_-_10px)] w-full flex-col overflow-hidden rounded-t-sheet bg-surface-solid shadow-[0_-10px_40px_rgb(0_0_0/0.5)] outline-none",
          "sm:max-h-[85dvh] sm:max-w-md sm:rounded-sheet sm:shadow-2xl",
          closing ? "animate-sheet-out sm:animate-dialog-out" : "animate-sheet-in sm:animate-dialog-in",
        ].join(" ")}
      >
        <div
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className="shrink-0 touch-none select-none"
        >
          <div className="mx-auto mt-2 h-[5px] w-9 rounded-full bg-fill-3 sm:hidden" />
          {(title || !hideClose) && (
            <div className="flex min-h-[52px] items-center gap-3 px-4 pb-1 pt-2 sm:pt-4">
              {title ? (
                <h2 id={titleId} className="min-w-0 flex-1 text-title3 font-bold text-label">
                  {title}
                </h2>
              ) : (
                <div className="min-w-0 flex-1" />
              )}
              {!hideClose && (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={closeLabel ?? t("common.close")}
                  className="-mr-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full active:scale-90"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-label-2">
                    <XIcon className="h-4 w-4 [stroke-width:2.4]" />
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4">
          {children}
        </div>

        {footer && (
          <div className="shrink-0 border-t border-sep px-4 pb-[max(16px,var(--safe-bottom))] pt-3 sm:pb-4">
            {footer}
          </div>
        )}
        {!footer && <div className="shrink-0 pb-safe sm:pb-0" />}
      </div>
    </div>,
    document.body,
  );
}

/**
 * A yes/no question with consequences — cancelling a request, signing out.
 * The destructive choice is red and first; "keep" is the neutral way out.
 */
export function ConfirmSheet({
  open,
  onClose,
  title,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  busy = false,
  destructive = true,
  error,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  message?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  destructive?: boolean;
  error?: string | null;
}) {
  const titleId = useId();
  const descId = useId();

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      hideClose
      role="alertdialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={message ? descId : undefined}
    >
      <div className="px-2 pb-2 pt-3 text-center">
        <h2 id={titleId} className="text-title3 font-bold text-label">
          {title}
        </h2>
        {message && (
          <p id={descId} className="mt-2 text-subhead text-label-2">
            {message}
          </p>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2.5 rounded-[14px] bg-danger/[0.1] px-3.5 py-3 text-left text-subhead text-label animate-fade-down"
        >
          <AlertIcon className="mt-0.5 h-[18px] w-[18px] shrink-0 text-danger" />
          <span>{error}</span>
        </div>
      )}

      <div className="mt-5 flex flex-col gap-2.5">
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className={`btn btn-lg w-full ${destructive ? "btn-destructive" : "btn-filled"}`}
        >
          {busy && <Spinner className="h-[18px] w-[18px]" />}
          <span>{confirmLabel}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="btn btn-lg btn-gray w-full"
        >
          {cancelLabel}
        </button>
      </div>
    </Sheet>
  );
}
