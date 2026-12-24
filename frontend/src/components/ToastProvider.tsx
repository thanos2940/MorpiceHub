import {
  Suspense,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useOptionalAuth } from "../auth";
import { retryableLazy as lazy } from "../utils/retryableLazy";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";
import { QuietChunkBoundary } from "./QuietChunkBoundary";
import { SilentToastAnnouncer } from "./SilentToastAnnouncer";
import type { ToastData } from "./Toast";

const ToastHost = lazy(() => import("./ToastHost"));

export type ToastInput = Omit<ToastData, "id"> & { id?: string };

export interface ToastContextValue {
  showToast: (toast: ToastData | ToastInput) => string;
  dismissToast: (id?: string) => void;
  clearToasts: () => void;
}

const MAX_QUEUED_TOASTS = 5;

function hasDiagnosticDetail(toast: ToastData): boolean {
  if (!toast.diagnostic) return false;
  if (typeof toast.diagnostic === "string") {
    return toast.diagnostic.trim().length > 0;
  }
  return Boolean(toast.diagnostic.detail || toast.diagnostic.code);
}

function isPersistentToast(toast: ToastData, showDiagnostics: boolean): boolean {
  if (toast.durationMs === 0 || toast.durationMs === Infinity) return true;
  return (
    toast.durationMs === undefined &&
    toast.type === "error" &&
    showDiagnostics &&
    hasDiagnosticDetail(toast)
  );
}

function getToastPriority(toast: ToastData, showDiagnostics: boolean): number {
  if (toast.onUndo || isPersistentToast(toast, showDiagnostics)) return 3;
  if (toast.type === "error") return 2;
  return 1;
}

interface ToastQueueState {
  active: ToastData | null;
  queue: ToastData[];
}

function enqueueBounded(
  queue: ToastData[],
  incoming: ToastData,
  showDiagnostics: boolean,
  position: "front" | "back" = "back",
): ToastData[] {
  const deduped = queue.filter((item) => item.id !== incoming.id);
  const next = position === "front" ? [incoming, ...deduped] : [...deduped, incoming];
  if (next.length <= MAX_QUEUED_TOASTS) return next;

  // Drop the oldest lowest-priority queued item so high-priority notices survive.
  let dropIndex = 0;
  let lowestPriority = Infinity;
  for (let i = 0; i < next.length; i += 1) {
    const prio = getToastPriority(next[i], showDiagnostics);
    if (prio < lowestPriority) {
      lowestPriority = prio;
      dropIndex = i;
    }
  }
  next.splice(dropIndex, 1);
  return next;
}

function pickNextFromQueue(
  queue: ToastData[],
  showDiagnostics: boolean,
): { next: ToastData | null; rest: ToastData[] } {
  if (queue.length === 0) return { next: null, rest: [] };
  let bestIndex = 0;
  let bestPriority = getToastPriority(queue[0], showDiagnostics);
  for (let i = 1; i < queue.length; i += 1) {
    const prio = getToastPriority(queue[i], showDiagnostics);
    if (prio > bestPriority) {
      bestPriority = prio;
      bestIndex = i;
    }
  }
  const rest = [...queue];
  const [next] = rest.splice(bestIndex, 1);
  return { next: next ?? null, rest };
}

export interface PendingUndoRecord<TKey extends string | number = string | number, TPayload = unknown> {
  key: TKey;
  payload: TPayload;
  toastId: string;
}

export interface UndoScopeHandlers<TPayload = unknown> {
  commit: (payload: TPayload, options: { keepalive: boolean }) => Promise<void> | void;
  onUndo?: (payload: TPayload) => void;
  onCommitSuccess?: (payload: TPayload) => void;
  onCommitError?: (payload: TPayload, error: unknown) => void;
  onFlush?: (toastId: string) => void;
}

export interface UndoScopeSnapshot<TKey extends string | number = string | number, TPayload = unknown> {
  pending: PendingUndoRecord<TKey, TPayload> | null;
  inFlightKeys: ReadonlySet<TKey>;
}

interface InternalPendingEntry {
  key: string | number;
  payload: unknown;
  toastId: string;
  durationMs: number;
  handlers: UndoScopeHandlers<unknown>;
  timer: ReturnType<typeof setTimeout> | null;
  timerStartedAt: number;
  remainingMs: number;
  paused: boolean;
}

interface InternalScopeState {
  pending: InternalPendingEntry | null;
  inFlightCounts: Map<string | number, number>;
  liveHandlers: Partial<UndoScopeHandlers<unknown>> | null;
  listeners: Set<() => void>;
  snapshot: UndoScopeSnapshot<string | number, unknown>;
}

const EMPTY_SET: ReadonlySet<string | number> = new Set();
const EMPTY_SNAPSHOT: UndoScopeSnapshot<string | number, unknown> = {
  pending: null,
  inFlightKeys: EMPTY_SET,
};

/**
 * Root-level coordinator for undoable deletes across routes.
 *
 * Keeps pending delete timers, in-flight keys, and route-independent commit
 * callbacks alive across tab switches and component unmounts, wires toast
 * hover/focus/drag pause directly by `toastId`, and flushes cleanly on
 * `pagehide` (`keepalive: true`) or sign-out.
 */
export class UndoCoordinator {
  private scopes = new Map<string, InternalScopeState>();

  private getOrCreateScope(scope: string): InternalScopeState {
    let state = this.scopes.get(scope);
    if (!state) {
      state = {
        pending: null,
        inFlightCounts: new Map(),
        liveHandlers: null,
        listeners: new Set(),
        snapshot: EMPTY_SNAPSHOT,
      };
      this.scopes.set(scope, state);
    }
    return state;
  }

  private emit(scope: string, state: InternalScopeState): void {
    state.snapshot = {
      pending: state.pending
        ? {
            key: state.pending.key,
            payload: state.pending.payload,
            toastId: state.pending.toastId,
          }
        : null,
      inFlightKeys:
        state.inFlightCounts.size === 0 ? EMPTY_SET : new Set(state.inFlightCounts.keys()),
    };
    for (const listener of state.listeners) {
      listener();
    }
    if (
      !state.pending &&
      state.inFlightCounts.size === 0 &&
      state.listeners.size === 0 &&
      !state.liveHandlers
    ) {
      this.scopes.delete(scope);
    }
  }

  private clearTimer(entry: InternalPendingEntry): void {
    if (entry.timer !== null) {
      globalThis.clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.timerStartedAt = 0;
  }

  private startTimer(scope: string, state: InternalScopeState, entry: InternalPendingEntry, ms: number): void {
    this.clearTimer(entry);
    const delay = Math.max(0, ms);
    entry.remainingMs = delay;
    if (delay <= 0) {
      this.flush(scope, { keepalive: false });
      return;
    }
    entry.timerStartedAt = Date.now();
    entry.timer = globalThis.setTimeout(() => {
      entry.timer = null;
      entry.timerStartedAt = 0;
      entry.remainingMs = 0;
      if (state.pending === entry) {
        this.flush(scope, { keepalive: false });
      }
    }, delay);
  }

  subscribe(scope: string, listener: () => void): () => void {
    const state = this.getOrCreateScope(scope);
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
      if (
        !state.pending &&
        state.inFlightCounts.size === 0 &&
        state.listeners.size === 0 &&
        !state.liveHandlers
      ) {
        this.scopes.delete(scope);
      }
    };
  }

  setLiveHandlers<TPayload>(
    scope: string,
    handlers: Partial<UndoScopeHandlers<TPayload>> | null,
  ): void {
    const state = this.scopes.get(scope);
    if (!state && !handlers) return;
    const target = state ?? this.getOrCreateScope(scope);
    target.liveHandlers = handlers as Partial<UndoScopeHandlers<unknown>> | null;
    if (
      !target.pending &&
      target.inFlightCounts.size === 0 &&
      target.listeners.size === 0 &&
      !target.liveHandlers
    ) {
      this.scopes.delete(scope);
    }
  }

  getSnapshot<TKey extends string | number, TPayload>(
    scope: string,
  ): UndoScopeSnapshot<TKey, TPayload> {
    const state = this.scopes.get(scope);
    if (!state) {
      return EMPTY_SNAPSHOT as UndoScopeSnapshot<TKey, TPayload>;
    }
    return state.snapshot as UndoScopeSnapshot<TKey, TPayload>;
  }

  schedule<TKey extends string | number, TPayload>(
    scope: string,
    key: TKey,
    payload: TPayload,
    toastId: string,
    durationMs: number,
    handlers: UndoScopeHandlers<TPayload>,
  ): boolean {
    const state = this.getOrCreateScope(scope);
    if (state.pending) {
      if (state.pending.key === key) return false;
      this.flush(scope, { keepalive: false });
    }
    const resolvedDuration = durationMs ?? UNDO_DELETE_DURATION_MS;
    const entry: InternalPendingEntry = {
      key,
      payload,
      toastId,
      durationMs: resolvedDuration,
      handlers: handlers as UndoScopeHandlers<unknown>,
      timer: null,
      timerStartedAt: 0,
      remainingMs: resolvedDuration,
      paused: false,
    };
    state.pending = entry;
    this.emit(scope, state);
    this.startTimer(scope, state, entry, resolvedDuration);
    return true;
  }

  undo<TKey extends string | number>(scope: string, key?: TKey): boolean {
    const state = this.scopes.get(scope);
    const current = state?.pending;
    if (!state || !current) return false;
    if (key !== undefined && current.key !== key) return false;

    this.clearTimer(current);
    state.pending = null;
    this.emit(scope, state);

    const onUndo = state.liveHandlers?.onUndo ?? current.handlers.onUndo;
    onUndo?.(current.payload);
    return true;
  }

  flush(scope: string, options?: { keepalive?: boolean }): boolean {
    const state = this.scopes.get(scope);
    const current = state?.pending;
    if (!state || !current) return false;

    // Clear pending synchronously before invoking commit so concurrent
    // `pagehide` + unmount/sign-out can never double-commit the same item.
    this.clearTimer(current);
    state.pending = null;
    current.paused = false;

    const keepalive = Boolean(options?.keepalive);
    const nextCount = (state.inFlightCounts.get(current.key) ?? 0) + 1;
    state.inFlightCounts.set(current.key, nextCount);
    this.emit(scope, state);

    if (!keepalive) {
      const onFlush = state.liveHandlers?.onFlush ?? current.handlers.onFlush;
      onFlush?.(current.toastId);
    }

    const commitFn = state.liveHandlers?.commit ?? current.handlers.commit;
    Promise.resolve()
      .then(() => commitFn(current.payload, { keepalive }))
      .then(() => {
        const onCommitSuccess =
          state.liveHandlers?.onCommitSuccess ?? current.handlers.onCommitSuccess;
        onCommitSuccess?.(current.payload);
      })
      .catch((err) => {
        const onCommitError =
          state.liveHandlers?.onCommitError ?? current.handlers.onCommitError;
        onCommitError?.(current.payload, err);
      })
      .finally(() => {
        const remaining = (state.inFlightCounts.get(current.key) ?? 1) - 1;
        if (remaining <= 0) {
          state.inFlightCounts.delete(current.key);
        } else {
          state.inFlightCounts.set(current.key, remaining);
        }
        this.emit(scope, state);
      });

    return true;
  }

  flushIfToast(scope: string, toastId: string | null | undefined): boolean {
    if (!toastId) return false;
    const state = this.scopes.get(scope);
    if (!state?.pending || state.pending.toastId !== toastId) return false;
    return this.flush(scope, { keepalive: false });
  }

  flushByToastId(toastId: string | null | undefined): boolean {
    if (!toastId) return false;
    let flushed = false;
    for (const [scope, state] of this.scopes.entries()) {
      if (state.pending?.toastId === toastId) {
        if (this.flush(scope, { keepalive: false })) {
          flushed = true;
        }
      }
    }
    return flushed;
  }

  flushAll(options?: { keepalive?: boolean }): boolean {
    let flushed = false;
    for (const scope of [...this.scopes.keys()]) {
      if (this.flush(scope, options)) {
        flushed = true;
      }
    }
    return flushed;
  }

  setToastPaused(paused: boolean, toastId: string | null, targetScope?: string): void {
    const entries =
      targetScope !== undefined
        ? (() => {
            const state = this.scopes.get(targetScope);
            return state ? ([[targetScope, state]] as [string, InternalScopeState][]) : [];
          })()
        : [...this.scopes.entries()];

    for (const [scope, state] of entries) {
      const current = state.pending;
      if (!current) continue;

      const matchesPending = toastId !== null && toastId === current.toastId;
      if (paused && matchesPending) {
        if (current.paused) continue;
        current.paused = true;
        if (current.timer !== null) {
          globalThis.clearTimeout(current.timer);
          current.timer = null;
          if (current.timerStartedAt > 0) {
            const elapsed = Date.now() - current.timerStartedAt;
            current.remainingMs = Math.max(0, current.remainingMs - elapsed);
            current.timerStartedAt = 0;
          }
        }
        continue;
      }

      // Resume when unpaused OR when a competing toast replaces the matching Undo toast.
      if (current.paused) {
        current.paused = false;
        this.startTimer(scope, state, current, current.remainingMs);
      }
    }
  }

  isHidden(scope: string, key: string | number): boolean {
    const state = this.scopes.get(scope);
    if (!state) return false;
    return state.pending?.key === key || state.inFlightCounts.has(key);
  }

  isInFlight(scope: string, key: string | number): boolean {
    const state = this.scopes.get(scope);
    return Boolean(state?.inFlightCounts.has(key));
  }

  hasPending(scope: string): boolean {
    return Boolean(this.scopes.get(scope)?.pending);
  }
}

const DEFAULT_TOAST_CONTEXT: ToastContextValue = {
  showToast: (toast) => toast.id ?? `toast-noop-${Date.now()}`,
  dismissToast: () => {},
  clearToasts: () => {},
};

const ToastContext = createContext<ToastContextValue>(DEFAULT_TOAST_CONTEXT);
const UndoCoordinatorContext = createContext<UndoCoordinator | null>(null);

let toastSeq = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const auth = useOptionalAuth();
  const showDiagnostics = auth?.user?.role === "admin";
  const showDiagnosticsRef = useRef(showDiagnostics);
  showDiagnosticsRef.current = showDiagnostics;

  const coordinatorRef = useRef<UndoCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new UndoCoordinator();
  }
  const coordinator = coordinatorRef.current;

  const [state, setState] = useState<ToastQueueState>({ active: null, queue: [] });
  const [hasShownToast, setHasShownToast] = useState(false);
  const activeToastRef = useRef<ToastData | null>(null);
  activeToastRef.current = state.active;

  const showToast = useCallback((input: ToastData | ToastInput): string => {
    const id = input.id ?? `toast-${Date.now()}-${++toastSeq}`;
    const incoming: ToastData = { ...input, id };
    setHasShownToast(true);
    setState((prev) => {
      const diag = showDiagnosticsRef.current;
      if (!prev.active) {
        return {
          active: incoming,
          queue: prev.queue.filter((item) => item.id !== id),
        };
      }
      if (prev.active.id === id) {
        return {
          active: incoming,
          queue: prev.queue.filter((item) => item.id !== id),
        };
      }

      const activePriority = getToastPriority(prev.active, diag);
      const incomingPriority = getToastPriority(incoming, diag);

      if (incomingPriority > activePriority) {
        return {
          active: incoming,
          queue: enqueueBounded(prev.queue, prev.active, diag, "front"),
        };
      }

      if (incomingPriority === activePriority && incoming.onUndo && prev.active.onUndo) {
        // A newer Undo toast (e.g. second delete in another scope) takes focus
        // while preserving the earlier Undo toast in the queue until it commits.
        return {
          active: incoming,
          queue: enqueueBounded(prev.queue, prev.active, diag, "front"),
        };
      }

      return {
        active: prev.active,
        queue: enqueueBounded(prev.queue, incoming, diag, "back"),
      };
    });
    return id;
  }, []);

  const dismissToast = useCallback((id?: string) => {
    setState((prev) => {
      const diag = showDiagnosticsRef.current;
      if (id !== undefined) {
        if (prev.active?.id === id) {
          const { next, rest } = pickNextFromQueue(prev.queue, diag);
          return { active: next, queue: rest };
        }
        if (prev.queue.some((item) => item.id === id)) {
          return {
            active: prev.active,
            queue: prev.queue.filter((item) => item.id !== id),
          };
        }
        return prev;
      }

      // Argument-less dismissToast() clears non-undo active toasts without
      // accidentally swallowing an active cross-tab Undo notification.
      if (!prev.active || prev.active.onUndo) {
        return prev;
      }
      const { next, rest } = pickNextFromQueue(prev.queue, diag);
      return { active: next, queue: rest };
    });
  }, []);

  const clearToasts = useCallback(() => {
    setState((prev) =>
      prev.active === null && prev.queue.length === 0 ? prev : { active: null, queue: [] },
    );
  }, []);

  const handleClose = useCallback(() => {
    const current = activeToastRef.current;
    if (!current) return;
    coordinator.flushByToastId(current.id);
    dismissToast(current.id);
  }, [coordinator, dismissToast]);

  const handlePauseChange = useCallback(
    (paused: boolean, toastId: string | null) => {
      coordinator.setToastPaused(paused, toastId);
    },
    [coordinator],
  );

  // Flush any pending undoable deletes with keepalive: true when the tab closes.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () => {
      coordinator.flushAll({ keepalive: true });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [coordinator]);

  // Clear user-scoped toasts and flush pending undoable deletes on sign-out.
  const prevUserRef = useRef(auth?.user ?? null);
  useEffect(() => {
    const currentUser = auth?.user ?? null;
    if (prevUserRef.current !== null && currentUser === null) {
      coordinator.flushAll({ keepalive: false });
      clearToasts();
    }
    prevUserRef.current = currentUser;
  }, [auth?.user, coordinator, clearToasts]);

  const value = useMemo<ToastContextValue>(
    () => ({ showToast, dismissToast, clearToasts }),
    [showToast, dismissToast, clearToasts],
  );

  return (
    <UndoCoordinatorContext.Provider value={coordinator}>
      <ToastContext.Provider value={value}>
        {children}
        {(hasShownToast || state.active !== null) && (
          <QuietChunkBoundary
            resetKey={state.active?.id ?? "none"}
            onRetry={ToastHost.reset}
            fallback={<SilentToastAnnouncer toast={state.active} />}
          >
            <Suspense fallback={null}>
              <ToastHost
                toast={state.active}
                showDiagnostics={showDiagnostics}
                onClose={handleClose}
                onPauseChange={handlePauseChange}
              />
            </Suspense>
          </QuietChunkBoundary>
        )}
      </ToastContext.Provider>
    </UndoCoordinatorContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

export function useUndoCoordinator(): UndoCoordinator | null {
  return useContext(UndoCoordinatorContext);
}
