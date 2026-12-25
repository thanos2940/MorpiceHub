import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { haptic } from "../utils/haptics";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";

import {
  AlertIcon,
  CheckCircleIcon,
  InfoIcon,
  XIcon,
} from "./Icons";
import { useLiveAnnouncer } from "./LiveAnnouncer";

export type ToastType = "success" | "error" | "info" | "warning";

export interface ToastDiagnostic {
  code?: string | number;
  service?: "radarr" | "sonarr" | "database" | "network" | "pulsarr";
  detail?: string;
}

export interface ToastData {
  id: string;
  type: ToastType;
  title: string;
  message: string;
  badge?: string;
  actionLabel?: string;
  commandName?: string;
  createdNew?: boolean;
  monitored?: boolean;
  diagnostic?: ToastDiagnostic | string;
  durationMs?: number;
  undoLabel?: string;
  onUndo?: () => void;
  action?: { label: string; onClick: () => void };
}

interface ToastProps {
  toast: ToastData | null;
  onClose: () => void;
  showDiagnostics?: boolean;
  onPauseChange?: (paused: boolean, toastId: string | null) => void;
}

const EXIT_MS = 240;
const SNAP_BACK_FALLBACK_MS = 400;
const DISMISS_OFFSET = -36;
const DISMISS_VELOCITY = -0.3; // px per ms (-300 px/s)
const ACTION_MIN_DURATION_MS = 8_000;

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  const contentEditable = el.getAttribute?.("contenteditable");
  if (
    contentEditable === "" ||
    contentEditable === "true" ||
    contentEditable === "plaintext-only"
  ) {
    return true;
  }
  return Boolean(
    el.closest?.(
      '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
    ),
  );
}

function isFocusInsideToastRegion(card: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active) return false;
  if (card?.contains(active)) return true;
  if (active.closest?.('[data-toast-region="true"]')) return true;
  const regions = document.querySelectorAll?.('[data-toast-region="true"]') ?? [];
  return Array.from(regions).some((region) => region.contains(active));
}

export function formatToastAnnouncement(
  toast: Pick<ToastData, "title" | "message" | "onUndo" | "undoLabel" | "action">,
  actionSuffix?: string | ((label: string) => string),
): string {
  const title = toast.title.trim();
  const message = toast.message.trim();
  let base = "";
  if (title && message) {
    if (title === message) {
      base = title;
    } else {
      base = /[.!?…]$/.test(title) ? `${title} ${message}` : `${title}. ${message}`;
    }
  } else {
    base = title || message;
  }

  const interactiveLabel =
    toast.onUndo && toast.undoLabel?.trim()
      ? toast.undoLabel.trim()
      : toast.action?.label?.trim() || "";

  if (!interactiveLabel) return base;

  const rawSuffix =
    typeof actionSuffix === "function"
      ? actionSuffix(interactiveLabel)
      : actionSuffix ?? `Action available: ${interactiveLabel}.`;
  const suffix = rawSuffix.trim();
  if (!suffix) return base;
  if (!base) return suffix;
  return /[.!?…]$/.test(base) ? `${base} ${suffix}` : `${base}. ${suffix}`;
}

export function Toast({ toast, onClose, showDiagnostics = false, onPauseChange }: ToastProps) {
  const { t, i18n } = useTranslation();
  const { announce } = useLiveAnnouncer();
  const canPortal = typeof document !== "undefined";
  const [renderedToast, setRenderedToast] = useState<ToastData | null>(toast);
  const [exiting, setExiting] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const timerRef = useRef<number | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const hapticFiredRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onPauseChangeRef = useRef(onPauseChange);
  onPauseChangeRef.current = onPauseChange;
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastT: number;
    velocity: number;
    moved: boolean;
  } | null>(null);
  const snapBackCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      snapBackCleanupRef.current?.();
      snapBackCleanupRef.current = null;
    };
  }, []);

  // Keep the last toast mounted briefly so its CSS exit animation can finish.
  useEffect(() => {
    if (!canPortal) {
      setRenderedToast(toast);
      setExiting(false);
      return;
    }
    if (toast) {
      setRenderedToast(toast);
      setExiting(false);
      return;
    }
    if (!renderedToast) return;
    setExiting(true);
    const timer = window.setTimeout(() => {
      setRenderedToast(null);
      setExiting(false);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [toast, canPortal, renderedToast]);

  const activeToast = toast ?? renderedToast;

  // Safely fall back in SSR / isolated test environments where i18next is uninitialized.
  const tr = (key: string, fallback: string, vars?: Record<string, unknown>) => {
    if (!i18n?.isInitialized) return fallback;
    const value = t(key, { ...vars, defaultValue: fallback });
    return !value || value === key ? fallback : value;
  };

  // Raw diagnostics are for the owner; everyone else gets the plain message.
  const diagnosticText =
    showDiagnostics &&
    activeToast &&
    (typeof activeToast.diagnostic === "string"
      ? activeToast.diagnostic.trim() || undefined
      : activeToast.diagnostic?.detail ||
        (activeToast.diagnostic?.code
          ? tr("requests.diagnosticCodeFallback", `Error ${activeToast.diagnostic.code}`, {
              code: activeToast.diagnostic.code,
            })
          : undefined));

  const isPersistent = Boolean(
    activeToast &&
      (activeToast.durationMs === 0 ||
        activeToast.durationMs === Infinity ||
        (activeToast.durationMs === undefined &&
          ((activeToast.type === "error" && Boolean(diagnosticText)) ||
            (Boolean(activeToast.action) && !activeToast.onUndo)))),
  );
  const rawDurationMs =
    activeToast?.durationMs ??
    (activeToast?.type === "error"
      ? 12_000
      : activeToast?.onUndo
        ? UNDO_DELETE_DURATION_MS
        : activeToast?.action
          ? ACTION_MIN_DURATION_MS
          : 5000);
  const durationMs = isPersistent
    ? 0
    : activeToast?.onUndo
      ? Math.max(rawDurationMs, UNDO_DELETE_DURATION_MS)
      : activeToast?.action
        ? Math.max(rawDurationMs, ACTION_MIN_DURATION_MS)
        : rawDurationMs;
  const remainingRef = useRef(durationMs);
  const startedAtRef = useRef(0);
  const lastToastIdRef = useRef<string | null>(null);

  if ((toast?.id ?? null) !== lastToastIdRef.current) {
    lastToastIdRef.current = toast?.id ?? null;
    remainingRef.current = durationMs;
  }

  const resolveActionLabel = (item: ToastData): string | undefined => {
    if (item.actionLabel) return item.actionLabel;
    if (!item.commandName) return undefined;
    switch (item.commandName) {
      case "MoviesSearch":
        return tr("requests.actions.movieSearch", "Movie search");
      case "SeriesSearch":
        return tr("requests.actions.seriesSearch", "Series search");
      case "SeasonSearch":
        return tr("requests.actions.seasonSearch", "Season search");
      case "EpisodeSearch":
        return tr("requests.actions.episodeSearch", "Episode search");
      default:
        return undefined;
    }
  };

  const hasUndo = Boolean(toast?.onUndo);
  const interactiveActionLabel =
    hasUndo && toast?.undoLabel?.trim()
      ? toast.undoLabel.trim()
      : toast?.action?.label?.trim() || "";
  const localizedActionSuffix = interactiveActionLabel
    ? tr("common.toastActionAvailable", `Action available: ${interactiveActionLabel}.`, {
        label: interactiveActionLabel,
      })
    : undefined;

  useEffect(() => {
    if (!toast) return;
    const text = formatToastAnnouncement(toast, localizedActionSuffix);
    if (!text) return;
    announce(text, toast.type === "error" ? "assertive" : "polite");
  }, [
    toast?.id,
    toast?.type,
    toast?.title,
    toast?.message,
    hasUndo,
    toast?.undoLabel,
    toast?.action?.label,
    localizedActionSuffix,
    announce,
  ]);

  useEffect(() => {
    setIsPaused(false);
    remainingRef.current = durationMs;
  }, [toast?.id, durationMs]);

  useEffect(() => {
    onPauseChangeRef.current?.(isPaused, toast?.id ?? null);
  }, [isPaused, toast?.id]);

  useEffect(() => {
    return () => {
      onPauseChangeRef.current?.(false, null);
    };
  }, []);

  useEffect(() => {
    if (!toast || isPersistent) return;
    if (isPaused) return;

    const remaining = remainingRef.current;
    if (remaining <= 0) {
      onCloseRef.current();
      return;
    }

    startedAtRef.current = Date.now();

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      startedAtRef.current = 0;
      remainingRef.current = 0;
      onCloseRef.current();
    }, remaining);

    return () => {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
        if (startedAtRef.current > 0) {
          const elapsed = Date.now() - startedAtRef.current;
          remainingRef.current = Math.max(0, remainingRef.current - elapsed);
          startedAtRef.current = 0;
        }
      }
    };
  }, [toast, isPaused, durationMs, isPersistent]);

  useEffect(() => {
    if (!toast) return;
    const onUndo = toast.onUndo;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.key === "Escape") {
        const rootEl = document.getElementById("root") as
          | (HTMLElement & { inert?: boolean })
          | null;
        if (rootEl?.inert && !isFocusInsideToastRegion(cardRef.current)) {
          return;
        }
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (
        onUndo &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "z"
      ) {
        if (isEditableElement(document.activeElement)) return;
        event.preventDefault();
        onUndo();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toast]);

  const tone =
    activeToast?.type === "success"
      ? { tile: "tile-green", bar: "bg-positive/70", badge: "tag-green", Icon: CheckCircleIcon }
      : activeToast?.type === "warning"
        ? { tile: "tile-amber", bar: "bg-warning/70", badge: "tag-amber", Icon: AlertIcon }
        : activeToast?.type === "info"
          ? { tile: "tile-blue", bar: "bg-info/70", badge: "tag-blue", Icon: InfoIcon }
          : { tile: "tile-red", bar: "bg-danger/70", badge: "tag-red", Icon: AlertIcon };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, a")) return;
    const card = cardRef.current;
    if (!card) return;
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    hapticFiredRef.current = false;
    setIsPaused(true);
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      lastY: event.clientY,
      lastT: performance.now(),
      velocity: 0,
      moved: false,
    };
    card.style.transition = "none";
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    const card = cardRef.current;
    if (!state || !card || event.pointerId !== state.pointerId) return;
    const now = performance.now();
    const dy = event.clientY - state.startY;
    state.velocity = (event.clientY - state.lastY) / Math.max(1, now - state.lastT);
    state.lastY = event.clientY;
    state.lastT = now;
    if (Math.abs(dy) > 2) state.moved = true;

    // Free upward drag up to -160px; elastic resistance downward.
    const offset = dy < 0 ? Math.max(-160, dy) : Math.sqrt(dy) * 1.5;
    card.style.transform = `translateY(${offset}px)`;

    if (offset < DISMISS_OFFSET && !hapticFiredRef.current) {
      hapticFiredRef.current = true;
      haptic();
    } else if (offset >= DISMISS_OFFSET) {
      hapticFiredRef.current = false;
    }
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    const card = cardRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    dragRef.current = null;
    setIsPaused(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if capture was already released.
    }
    if (!card) return;
    snapBackCleanupRef.current?.();
    snapBackCleanupRef.current = null;

    const dy = event.clientY - state.startY;
    if (dy < DISMISS_OFFSET || (dy < -8 && state.velocity < DISMISS_VELOCITY)) {
      if (!hapticFiredRef.current) {
        hapticFiredRef.current = true;
        haptic();
      }
      card.style.setProperty("--toast-drag", `${Math.max(-160, Math.min(0, dy))}px`);
      card.style.transition = "";
      card.style.transform = "";
      onCloseRef.current();
      return;
    }

    if (!state.moved || !card.style.transform) {
      card.style.transition = "";
      card.style.transform = "";
      return;
    }

    const clearInlineStyles = () => {
      cleanup();
      card.style.transform = "";
      card.style.transition = "";
    };
    const onTransitionEnd = (ev: TransitionEvent) => {
      if (ev.target === card && ev.propertyName === "transform") {
        clearInlineStyles();
      }
    };
    const fallbackTimer = window.setTimeout(clearInlineStyles, SNAP_BACK_FALLBACK_MS);
    const cleanup = () => {
      card.removeEventListener("transitionend", onTransitionEnd);
      window.clearTimeout(fallbackTimer);
      if (snapBackCleanupRef.current === cleanup) {
        snapBackCleanupRef.current = null;
      }
    };
    snapBackCleanupRef.current = cleanup;
    card.addEventListener("transitionend", onTransitionEnd);
    card.style.transition = "transform 0.35s cubic-bezier(0.16, 1, 0.3, 1)";
    card.style.transform = "translateY(0)";
  };

  if (!activeToast && !canPortal) {
    return null;
  }

  const cardClassName =
    "material-thick pointer-events-auto relative w-full max-w-md touch-none select-none overflow-hidden rounded-card p-3.5 shadow-[0_16px_40px_-12px_rgb(0_0_0/0.75)] ring-1 ring-inset ring-white/[0.1]";

  const renderToastBody = (item: ToastData) => (
    <>
      <div className="flex items-start gap-3">
        <span className={`icon-tile mt-0.5 h-9 w-9 rounded-[10px] ${tone.tile}`}>
          <tone.Icon className="h-5 w-5 [stroke-width:2]" />
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:items-start sm:gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="text-subhead font-semibold text-label">{item.title}</p>
              {item.badge && (
                <span
                  className={`tag h-5 px-2 ${
                    item.createdNew
                      ? "bg-accent/[0.16] text-accent-text ring-1 ring-inset ring-accent/30"
                      : tone.badge
                  }`}
                >
                  {item.badge}
                </span>
              )}
              {resolveActionLabel(item) && (
                <span className="tag tag-gray h-5 px-2">{resolveActionLabel(item)}</span>
              )}
            </div>

            <p
              className={`mt-0.5 break-words text-subhead text-label-2${
                item.onUndo ? " line-clamp-2" : ""
              }`}
            >
              {item.message}
            </p>

            {showDiagnostics && diagnosticText && (
              <div className="mt-2.5 rounded-[12px] bg-danger/[0.1] px-3 py-2">
                <div className="flex items-center justify-between gap-2 text-caption font-semibold text-danger-text">
                  <span>{tr("requests.diagnosticLabel", "Diagnostics")}</span>
                  {typeof item.diagnostic === "object" && item.diagnostic?.code && (
                    <span className="font-mono">{item.diagnostic.code}</span>
                  )}
                </div>
                <p className="mt-0.5 break-words font-mono text-footnote text-label-2">
                  {diagnosticText}
                </p>
              </div>
            )}
          </div>

          {item.onUndo && item.undoLabel && (
            <button
              type="button"
              aria-keyshortcuts="Control+Z Meta+Z"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                item.onUndo?.();
              }}
              className="flex min-h-[44px] shrink-0 self-start items-center justify-center rounded-full bg-accent/[0.18] px-3.5 py-1.5 text-footnote font-semibold text-accent-text ring-1 ring-inset ring-accent/35 sm:-mt-1.5 transition-transform hover:bg-accent/[0.26] active:scale-95"
            >
              {item.undoLabel}
            </button>
          )}
          {!(item.onUndo && item.undoLabel) && item.action && (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                item.action?.onClick();
              }}
              className="flex min-h-[44px] shrink-0 self-start items-center justify-center rounded-full bg-accent/[0.18] px-3.5 py-1.5 text-footnote font-semibold text-accent-text ring-1 ring-inset ring-accent/35 sm:-mt-1.5 transition-transform hover:bg-accent/[0.26] active:scale-95"
            >
              {item.action.label}
            </button>
          )}
        </div>

        <div className="-mr-1.5 -mt-1.5 flex shrink-0 items-center">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onClose}
            aria-label={tr("common.close", "Close")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-transform active:scale-90"
          >
            <XIcon className="h-[18px] w-[18px] [stroke-width:2.2]" />
          </button>
        </div>
      </div>
      {!isPersistent && (
        <span
          key={`bar-${item.id}-${durationMs}`}
          data-toast-progress=""
          aria-hidden="true"
          style={{
            animationDuration: `${durationMs}ms`,
            animationPlayState: isPaused || exiting || !canPortal ? "paused" : "running",
          }}
          className={`absolute bottom-0 left-5 right-5 h-[2px] origin-left rounded-full animate-toast-progress ${
            item.onUndo ? "bg-accent/85" : tone.bar
          }`}
        />
      )}
    </>
  );

  const content = (
    <div
      className="pointer-events-none fixed inset-x-0 top-0 z-[70] flex justify-center px-3 pt-[calc(var(--safe-top)+8px)]"
      role="region"
      aria-label={tr("common.notifications", "Notifications")}
      data-toast-region="true"
    >
      {canPortal
        ? activeToast && (
            <div
              key={activeToast.id}
              ref={cardRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onMouseEnter={() => setIsPaused(true)}
              onMouseLeave={() => setIsPaused(false)}
              onFocus={() => setIsPaused(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setIsPaused(false);
                }
              }}
              className={`${cardClassName} ${exiting ? "animate-toast-out" : "animate-toast-in"}`}
            >
              {renderToastBody(activeToast)}
            </div>
          )
        : toast && (
            <div className={cardClassName}>
              {renderToastBody(toast)}
            </div>
          )}
    </div>
  );

  // Portalled: pages animate in with a transform, and a fixed element inside
  // a transformed ancestor is positioned against that ancestor, not the screen.
  return canPortal ? createPortal(content, document.body) : content;
}
