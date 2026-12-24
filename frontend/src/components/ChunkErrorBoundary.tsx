import {
  Component,
  Fragment,
  Suspense,
  createElement,
  forwardRef,
  useEffect,
  type ComponentPropsWithRef,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";

import i18n from "i18next";

import { subscribeApiTransport } from "../api";
import { AlertIcon, Spinner, XIcon } from "./Icons";
import { useLiveAnnouncer } from "./LiveAnnouncer";
import type { ToastData } from "./Toast";

export type RetryableLazyComponent<T extends ComponentType<any>> = ComponentType<
  ComponentPropsWithRef<T>
> & {
  /** Clears a rejected load state so the next render retries the dynamic import. */
  reset: () => void;
};

type LazyLoadState<T extends ComponentType<any>> =
  | { status: "idle" }
  | { status: "pending"; promise: Promise<void> }
  | { status: "resolved"; component: T }
  | { status: "rejected"; error: unknown };

/**
 * Retryable lazy component factory: wraps a dynamic import loader so a rejected
 * chunk load can be cleared via `.reset()` and retried without reloading the
 * entire app, while keeping a stable resolved component identity for mounted
 * sibling instances.
 */
export function retryableLazy<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): RetryableLazyComponent<T> {
  let state: LazyLoadState<T> = { status: "idle" };

  function startLoad(): Promise<void> {
    let rawPromise: Promise<{ default: T }>;
    try {
      rawPromise = loader();
    } catch (error: unknown) {
      state = { status: "rejected", error };
      throw error;
    }

    let promise: Promise<void>;
    promise = rawPromise.then(
      (mod) => {
        if (state.status === "pending" && state.promise === promise) {
          if (mod && mod.default) {
            state = { status: "resolved", component: mod.default };
          } else {
            state = {
              status: "rejected",
              error: new Error("Lazy module did not export a default component"),
            };
          }
        }
      },
      (error: unknown) => {
        if (state.status === "pending" && state.promise === promise) {
          state = { status: "rejected", error };
        }
      },
    );
    state = { status: "pending", promise };
    return promise;
  }

  const Retryable = forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    if (state.status === "idle") {
      throw startLoad();
    }
    if (state.status === "pending") {
      throw state.promise;
    }
    if (state.status === "rejected") {
      throw state.error;
    }
    return createElement(
      state.component as unknown as ComponentType<Record<string, unknown>>,
      ref ? { ...props, ref } : props,
    );
  });
  Retryable.displayName = "RetryableLazy";

  const component = Retryable as unknown as RetryableLazyComponent<T>;
  component.reset = () => {
    if (state.status === "rejected") {
      state = { status: "idle" };
    }
  };
  return component;
}

const FALLBACK_COPY = {
  el: {
    title: "Αδυναμία φόρτωσης",
    message:
      "Δεν ήταν δυνατή η φόρτωση αυτής της ενότητας αυτή τη στιγμή. Έλεγξε τη σύνδεσή σου και δοκίμασε ξανά.",
    retry: "Δοκίμασε ξανά",
    dismiss: "Κλείσιμο",
    loading: "Φόρτωση…",
  },
  en: {
    title: "Couldn't load this view",
    message: "Couldn't load this section right now. Check your connection and try again.",
    retry: "Try again",
    dismiss: "Close",
    loading: "Loading…",
  },
};

function getLocalizedCopy() {
  const lang = i18n.language === "el" ? "el" : "en";
  const fallback = FALLBACK_COPY[lang];
  if (!i18n.isInitialized) return fallback;
  return {
    title: i18n.t("errorBoundary.chunkLoadTitle", { defaultValue: fallback.title }),
    message: i18n.t("errorBoundary.chunkLoadFailed", { defaultValue: fallback.message }),
    retry: i18n.t("errorBoundary.retry", { defaultValue: fallback.retry }),
    dismiss: i18n.t("errorBoundary.dismiss", { defaultValue: fallback.dismiss }),
    loading: i18n.t("errorBoundary.chunkLoading", { defaultValue: fallback.loading }),
  };
}

export type ChunkErrorVariant = "card" | "compact" | "overlay" | "silent";

export interface ChunkErrorBoundaryProps {
  children: ReactNode;
  /** Changing this resets the boundary and clears any cached rejection. */
  resetKey?: string | number | boolean;
  /** Invoked before remounting children on Retry, reconnect, or resetKey change. */
  onRetry?: () => void;
  /** Optional dismiss handler for overlay recovery cards. */
  onDismiss?: () => void;
  /** Visual presentation for the fallback UI. Defaults to `"card"`. */
  variant?: ChunkErrorVariant;
  /** When false, suppresses rendering the error fallback (e.g. closed overlay). */
  active?: boolean;
  /** Optional heading override. */
  title?: string;
  /** Optional body message override. */
  message?: string;
  /** Optional retry button label override. */
  retryLabel?: string;
  /** Optional dismiss button label override. */
  dismissLabel?: string;
  /** Optional custom fallback element (used with `variant="silent"` or custom UI). */
  fallback?: ReactNode;
  /** Optional custom fallback renderer receiving `retry` and `dismiss` actions. */
  renderFallback?: (actions: { retry: () => void; dismiss?: () => void }) => ReactNode;
  /** Optional class applied to the wrapper div around children. */
  className?: string;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
  retryKey: number;
}

/**
 * Shared error boundary for lazy-loaded chunks and overlays.
 *
 * Isolates dynamic import failures locally so the surrounding shell or active
 * chat conversation stays mounted, supports manual Retry and Dismiss actions,
 * clears rejected lazy loaders via `onRetry`, resets when `resetKey` changes,
 * and auto-retries when `subscribeApiTransport` emits a `reconnect` event.
 *
 * Intentionally avoids importing any `UI_SHARED_MODULES` (such as `Sheet`,
 * `Toast`, or `InlineErrorBanner`) so it stays safely in the entry chunk.
 */
export class ChunkErrorBoundary extends Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  state: ChunkErrorBoundaryState = { hasError: false, retryKey: 0 };
  private unsubscribeTransport: (() => void) | null = null;

  static getDerivedStateFromError(): Partial<ChunkErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidMount() {
    this.unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.hasError && this.props.active !== false) {
        this.handleRetry();
      }
    });
  }

  componentWillUnmount() {
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
    if (this.state.hasError) {
      this.props.onRetry?.();
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Lazy chunk error caught by ChunkErrorBoundary:", error, info);
  }

  componentDidUpdate(
    prevProps: ChunkErrorBoundaryProps,
    prevState: ChunkErrorBoundaryState,
  ) {
    if (!prevState.hasError || !this.state.hasError || this.props.active === false) {
      return;
    }
    const resetKeyChanged = prevProps.resetKey !== this.props.resetKey;
    const becameActive = prevProps.active === false;
    if (resetKeyChanged) {
      prevProps.onRetry?.();
      this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }));
    } else if (becameActive) {
      this.handleRetry();
    }
  }

  private handleRetry = () => {
    this.props.onRetry?.();
    this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }));
  };

  private handleDismiss = () => {
    this.props.onDismiss?.();
  };

  render() {
    const {
      children,
      variant = "card",
      active = true,
      title,
      message,
      retryLabel,
      dismissLabel,
      fallback,
      renderFallback,
      onDismiss,
      className,
    } = this.props;

    if (!this.state.hasError) {
      if (className) {
        return (
          <div key={this.state.retryKey} className={className}>
            {children}
          </div>
        );
      }
      return <Fragment key={this.state.retryKey}>{children}</Fragment>;
    }

    if (!active) {
      return null;
    }

    if (renderFallback) {
      return renderFallback({
        retry: this.handleRetry,
        dismiss: onDismiss ? this.handleDismiss : undefined,
      });
    }

    if (variant === "silent") {
      return fallback ?? null;
    }

    const copy = getLocalizedCopy();
    const resolvedTitle = title ?? copy.title;
    const resolvedMessage = message ?? copy.message;
    const resolvedRetry = retryLabel ?? copy.retry;
    const resolvedDismiss = dismissLabel ?? copy.dismiss;

    if (variant === "compact") {
      return (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-card bg-warning/[0.1] px-4 py-3 ring-1 ring-inset ring-warning/25"
        >
          <div className="flex min-w-0 items-center gap-2.5 text-subhead text-label">
            <AlertIcon className="h-5 w-5 shrink-0 text-warning" />
            <span className="min-w-0 break-words">{resolvedMessage}</span>
          </div>
          <button
            type="button"
            onClick={this.handleRetry}
            className="btn btn-sm btn-gray shrink-0"
          >
            {resolvedRetry}
          </button>
        </div>
      );
    }

    if (variant === "overlay") {
      return (
        <div
          role="alert"
          className="pointer-events-none fixed inset-x-0 bottom-0 z-[75] flex justify-center px-4 pb-[calc(max(var(--tabbar-space),var(--safe-bottom))_+_16px)] pt-4"
        >
          <div className="material-thick pointer-events-auto w-full max-w-md rounded-card p-4 shadow-[0_16px_40px_-12px_rgb(0_0_0/0.75)] ring-1 ring-inset ring-white/[0.1]">
            <div className="flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                <AlertIcon className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-subhead font-semibold text-label">{resolvedTitle}</p>
                <p className="mt-1 text-footnote text-label-2">{resolvedMessage}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={this.handleRetry}
                    className="btn btn-sm btn-filled"
                  >
                    {resolvedRetry}
                  </button>
                  {onDismiss && (
                    <button
                      type="button"
                      onClick={this.handleDismiss}
                      className="btn btn-sm btn-gray"
                    >
                      {resolvedDismiss}
                    </button>
                  )}
                </div>
              </div>
              {onDismiss && (
                <button
                  type="button"
                  onClick={this.handleDismiss}
                  aria-label={resolvedDismiss}
                  className="-mr-1.5 -mt-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill active:bg-fill-2"
                >
                  <XIcon className="h-[18px] w-[18px]" />
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        role="alert"
        className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center"
      >
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
          <AlertIcon className="h-6 w-6" />
        </span>
        <p className="mt-3 text-body font-semibold text-label">{title ?? resolvedMessage}</p>
        <button
          type="button"
          onClick={this.handleRetry}
          className="btn btn-sm btn-gray mt-4"
        >
          {resolvedRetry}
        </button>
      </div>
    );
  }
}

/**
 * Accessible floating loading indicator shown while a lazy sheet/overlay chunk
 * downloads on a slow or throttled network.
 */
export function ChunkOverlayLoading({ label }: { label?: string }) {
  const copy = getLocalizedCopy();
  const text = label ?? copy.loading;
  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[75] flex justify-center px-4 pb-[calc(max(var(--tabbar-space),var(--safe-bottom))_+_16px)]"
    >
      <div className="material-thick inline-flex items-center gap-2.5 rounded-full px-4 py-2.5 text-subhead font-medium text-label shadow-[0_12px_32px_-8px_rgb(0_0_0/0.65)] ring-1 ring-inset ring-white/[0.1]">
        <Spinner className="h-4 w-4 text-accent-text" />
        <span>{text}</span>
      </div>
    </div>
  );
}

/**
 * Fallback rendered inside `ChunkErrorBoundary` (`variant="silent"`) when the
 * lazy `Toast` chunk fails to load: preserves screen-reader announcements via
 * the root `LiveAnnouncer` without crashing the shell or chat thread.
 */
export function SilentToastAnnouncer({ toast }: { toast: ToastData | null }) {
  const { announce } = useLiveAnnouncer();

  useEffect(() => {
    if (!toast) return;
    const title = toast.title.trim();
    const message = toast.message.trim();
    const text =
      title && message
        ? title === message
          ? title
          : /[.!?…]$/.test(title)
            ? `${title} ${message}`
            : `${title}. ${message}`
        : title || message;
    if (!text) return;
    announce(text, toast.type === "error" ? "assertive" : "polite");
  }, [toast?.id, toast?.type, toast?.title, toast?.message, announce]);

  return null;
}

/**
 * Slot for a lazy sheet: a spinner pill while it downloads, and a dismissible
 * retry card if the download fails, instead of taking the whole page down.
 */
export function LazySheetSlot({
  chunk,
  open,
  onClose,
  children,
}: {
  chunk: { reset: () => void };
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <ChunkErrorBoundary
      variant="overlay"
      active={open}
      resetKey={open}
      onRetry={chunk.reset}
      onDismiss={onClose}
    >
      <Suspense fallback={open ? <ChunkOverlayLoading /> : null}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}

/** Slot for a lazy toast: if its chunk fails, the text is still announced. */
export function LazyToastSlot({
  chunk,
  toast,
  children,
}: {
  chunk: { reset: () => void };
  toast: ToastData | null;
  children: ReactNode;
}) {
  return (
    <ChunkErrorBoundary
      variant="silent"
      resetKey={toast?.id ?? "none"}
      onRetry={chunk.reset}
      fallback={<SilentToastAnnouncer toast={toast} />}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}

export default ChunkErrorBoundary;
