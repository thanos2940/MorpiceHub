import { useEffect, useId, useRef, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { useModalDialog } from "../hooks/useModalDialog";
import { usePresence } from "../hooks/usePresence";
import { createDragFrameScheduler, type DragFrameScheduler } from "../utils/dragFrame";
import { haptic } from "../utils/haptics";
import { AlertIcon, Spinner, XIcon } from "./Icons";

const EXIT_MS = 300;
const SNAP_BACK_FALLBACK_MS = 500;
const DISMISS_DISTANCE = 110;
const DISMISS_VELOCITY = 0.55; // px per ms

interface SheetSurfaceSnapshot {
  title?: ReactNode;
  header?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  closeLabel?: string;
  hideClose: boolean;
  role: "dialog" | "alertdialog";
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
}

interface ConfirmSheetSnapshot {
  title: string;
  message?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  busy: boolean;
  destructive: boolean;
  error?: string | null;
}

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
export function Sheet(props: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Custom header rendered inside the swipe-to-dismiss drag handle. */
  header?: ReactNode;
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
  const { open, onClose } = props;
  const { t } = useTranslation();
  const titleId = useId();
  const { mounted, leaving: closing } = usePresence(open, EXIT_MS);
  const panelRef = useRef<HTMLDivElement>(null);
  const snapshotRef = useRef<SheetSurfaceSnapshot | null>(null);
  const drag = useRef<{ startY: number; lastY: number; lastT: number; velocity: number } | null>(
    null,
  );
  const snapBackCleanupRef = useRef<(() => void) | null>(null);
  const isWideRef = useRef(false);
  const dragFrameRef = useRef<DragFrameScheduler<number> | null>(null);
  if (!dragFrameRef.current) {
    dragFrameRef.current = createDragFrameScheduler<number>((offset) => {
      const panel = panelRef.current;
      if (!panel) return;
      panel.style.transform = `translateY(${offset}px)`;
    });
  }

  const liveSurface: SheetSurfaceSnapshot = {
    title: props.title,
    header: props.header,
    children: props.children,
    footer: props.footer,
    closeLabel: props.closeLabel,
    hideClose: props.hideClose ?? false,
    role: props.role ?? "dialog",
    ariaLabel: props.ariaLabel,
    ariaLabelledBy: props.ariaLabelledBy,
    ariaDescribedBy: props.ariaDescribedBy,
  };

  if (open) {
    snapshotRef.current = liveSurface;
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(min-width: 640px)");
    isWideRef.current = mql.matches;
    const onChange = (event?: MediaQueryListEvent) => {
      isWideRef.current = typeof event?.matches === "boolean" ? event.matches : mql.matches;
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    return () => {
      dragFrameRef.current?.cancel();
      snapBackCleanupRef.current?.();
      snapBackCleanupRef.current = null;
    };
  }, []);

  // Keep the sheet mounted through its exit animation via usePresence, clear
  // any drag offset on open, and release latched nodes once unmounted so closed
  // sheets do not retain React trees in memory.
  useEffect(() => {
    if (open) {
      panelRef.current?.style.removeProperty("--sheet-drag");
      return;
    }
    dragFrameRef.current?.cancel();
    drag.current = null;
    if (!mounted) {
      snapshotRef.current = null;
    }
  }, [open, mounted]);

  useModalDialog({ open, onClose, panelRef });

  if (!mounted || typeof document === "undefined") return null;

  const {
    title,
    header,
    children,
    footer,
    closeLabel,
    hideClose,
    role,
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
  } = open ? liveSurface : (snapshotRef.current ?? liveSurface);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (closing || isWideRef.current || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    const panel = panelRef.current;
    if (!panel) return;
    dragFrameRef.current?.cancel();
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture may fail if the pointer is no longer active; drag still works.
    }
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
    dragFrameRef.current?.schedule(offset);
  };

  const snapBackPanel = (panel: HTMLDivElement) => {
    if (!panel.style.transform) {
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

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    dragFrameRef.current?.cancel();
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
    snapBackPanel(panel);
  };

  const onPointerCancel = () => {
    const state = drag.current;
    const panel = panelRef.current;
    drag.current = null;
    dragFrameRef.current?.cancel();
    if (!state || !panel) return;
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;
    snapBackPanel(panel);
  };

  const resolvedLabelledBy = ariaLabelledBy ?? (title ? titleId : undefined);
  const resolvedLabel = resolvedLabelledBy ? undefined : (ariaLabel ?? t("common.dialog", { defaultValue: "Dialog" }));
  const hasHeader = Boolean(header || title || !hideClose);

  return createPortal(
    <div
      className={`fixed inset-0 z-[60] flex items-end justify-center sm:items-center sm:p-6 ${closing ? "pointer-events-none" : ""}`}
    >
      <div
        aria-hidden="true"
        onClick={closing ? undefined : onClose}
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
          closing ? "pointer-events-none animate-sheet-out sm:animate-dialog-out" : "animate-sheet-in sm:animate-dialog-in",
        ].join(" ")}
      >
        <div
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          className="shrink-0 touch-none select-none"
        >
          {hasHeader ? (
            <div className="mx-auto mt-2 h-[5px] w-9 rounded-full bg-fill-3 sm:hidden" />
          ) : (
            <div className="flex min-h-[44px] items-start justify-center pt-2 sm:hidden">
              <div className="h-[5px] w-9 rounded-full bg-fill-3" />
            </div>
          )}
          {header ? (
            <div className="px-4">{header}</div>
          ) : (title || !hideClose) ? (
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
                  onClick={closing ? undefined : onClose}
                  aria-label={closeLabel ?? t("common.close")}
                  className="-mr-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full active:scale-90"
                >
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-label-2">
                    <XIcon className="h-4 w-4 [stroke-width:2.4]" />
                  </span>
                </button>
              )}
            </div>
          ) : null}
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
export function ConfirmSheet(props: {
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
  const { open, onClose, onConfirm } = props;
  const titleId = useId();
  const descId = useId();
  const { mounted } = usePresence(open, EXIT_MS);
  const snapshotRef = useRef<ConfirmSheetSnapshot | null>(null);

  const liveConfirm: ConfirmSheetSnapshot = {
    title: props.title,
    message: props.message,
    confirmLabel: props.confirmLabel,
    cancelLabel: props.cancelLabel,
    busy: props.busy ?? false,
    destructive: props.destructive ?? true,
    error: props.error,
  };

  if (open) {
    snapshotRef.current = liveConfirm;
  }

  useEffect(() => {
    if (!mounted) {
      snapshotRef.current = null;
    }
  }, [mounted]);

  const { title, message, confirmLabel, cancelLabel, busy, destructive, error } = open
    ? liveConfirm
    : (snapshotRef.current ?? liveConfirm);

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      hideClose
      role="alertdialog"
      ariaLabelledBy={titleId}
      ariaDescribedBy={message ? descId : undefined}
      header={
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
      }
    >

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
