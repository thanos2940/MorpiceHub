import { UNDO_DELETE_DURATION_MS } from "./undo";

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
