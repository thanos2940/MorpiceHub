import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { UNDO_DELETE_DURATION_MS } from "../utils/undo";

export interface PendingUndoableDelete<TKey extends string | number, TPayload> {
  key: TKey;
  payload: TPayload;
  toastId: string;
}

export interface UseUndoableDeleteOptions<TPayload> {
  durationMs?: number;
  /**
   * When false (e.g. an inactive kept-alive tab), any pending delete is flushed
   * immediately so it never lingers off-screen. Defaults to true.
   */
  active?: boolean;
  commit: (payload: TPayload, options: { keepalive: boolean }) => Promise<void> | void;
  onUndo?: (payload: TPayload) => void;
  onCommitSuccess?: (payload: TPayload) => void;
  onCommitError?: (payload: TPayload, error: unknown) => void;
  /**
   * Called synchronously when a pending item transitions to committing while
   * mounted (e.g. timer expiry or explicit flush), allowing the caller to clear
   * a matching Undo toast without clobbering unrelated toasts.
   */
  onFlush?: (toastId: string) => void;
}

export interface UseUndoableDeleteResult<TKey extends string | number, TPayload> {
  pending: PendingUndoableDelete<TKey, TPayload> | null;
  inFlightKeys: ReadonlySet<TKey>;
  hiddenKeys: ReadonlySet<TKey>;
  schedule: (key: TKey, payload: TPayload, toastId: string) => boolean;
  undo: (key?: TKey) => boolean;
  flush: (options?: { keepalive?: boolean }) => boolean;
  flushIfToast: (toastId: string | null | undefined) => boolean;
  setToastPaused: (paused: boolean, toastId: string | null) => void;
  isHidden: (key: TKey) => boolean;
  isInFlight: (key: TKey) => boolean;
  hasPending: () => boolean;
}

const DEFAULT_DURATION_MS = UNDO_DELETE_DURATION_MS;

/**
 * Shared undoable-delete state machine decoupled from Toast visibility.
 *
 * Owns:
 * - A single pending undoable delete with an independent commit timer
 * - A set of in-flight delete keys so background polls/reloads never resurrect items
 * - Synchronized pause/resume only while the matching Undo toast is hovered, focused, or dragged
 * - Guaranteed at-most-once flushing on timer expiry, next delete, tab deactivation,
 *   component unmount, and `pagehide` (with `keepalive: true`).
 */
export function useUndoableDelete<TKey extends string | number, TPayload>({
  durationMs = DEFAULT_DURATION_MS,
  active = true,
  commit,
  onUndo,
  onCommitSuccess,
  onCommitError,
  onFlush,
}: UseUndoableDeleteOptions<TPayload>): UseUndoableDeleteResult<TKey, TPayload> {
  const [pending, setPending] = useState<PendingUndoableDelete<TKey, TPayload> | null>(null);
  const [inFlightKeys, setInFlightKeys] = useState<ReadonlySet<TKey>>(() => new Set());

  const pendingRef = useRef<PendingUndoableDelete<TKey, TPayload> | null>(null);
  const inFlightCountsRef = useRef<Map<TKey, number>>(new Map());
  const mountedRef = useRef(true);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerStartedAtRef = useRef(0);
  const remainingMsRef = useRef(durationMs);
  const pausedRef = useRef(false);

  const durationMsRef = useRef(durationMs);
  durationMsRef.current = durationMs;
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const onCommitSuccessRef = useRef(onCommitSuccess);
  onCommitSuccessRef.current = onCommitSuccess;
  const onCommitErrorRef = useRef(onCommitError);
  onCommitErrorRef.current = onCommitError;
  const onFlushRef = useRef(onFlush);
  onFlushRef.current = onFlush;

  const clearCommitTimer = useCallback(() => {
    if (timerRef.current !== null) {
      globalThis.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    timerStartedAtRef.current = 0;
  }, []);

  const syncInFlightState = useCallback(() => {
    if (!mountedRef.current) return;
    setInFlightKeys(new Set(inFlightCountsRef.current.keys()));
  }, []);

  const flush = useCallback(
    (options?: { keepalive?: boolean }): boolean => {
      const current = pendingRef.current;
      if (!current) return false;

      // Clear pending synchronously before invoking commit so concurrent
      // `pagehide` + React unmount can never double-commit the same item.
      clearCommitTimer();
      pendingRef.current = null;
      pausedRef.current = false;
      remainingMsRef.current = durationMsRef.current;

      const keepalive = Boolean(options?.keepalive);
      const nextCount = (inFlightCountsRef.current.get(current.key) ?? 0) + 1;
      inFlightCountsRef.current.set(current.key, nextCount);

      if (mountedRef.current) {
        setPending(null);
        syncInFlightState();
        if (!keepalive) {
          onFlushRef.current?.(current.toastId);
        }
      }

      Promise.resolve()
        .then(() => commitRef.current(current.payload, { keepalive }))
        .then(() => {
          if (mountedRef.current) {
            onCommitSuccessRef.current?.(current.payload);
          }
        })
        .catch((err) => {
          if (mountedRef.current) {
            onCommitErrorRef.current?.(current.payload, err);
          }
        })
        .finally(() => {
          const remaining = (inFlightCountsRef.current.get(current.key) ?? 1) - 1;
          if (remaining <= 0) {
            inFlightCountsRef.current.delete(current.key);
          } else {
            inFlightCountsRef.current.set(current.key, remaining);
          }
          syncInFlightState();
        });

      return true;
    },
    [clearCommitTimer, syncInFlightState],
  );

  const startCommitTimer = useCallback(
    (ms: number) => {
      clearCommitTimer();
      const delay = Math.max(0, ms);
      remainingMsRef.current = delay;
      if (delay <= 0) {
        flush({ keepalive: false });
        return;
      }
      timerStartedAtRef.current = Date.now();
      timerRef.current = globalThis.setTimeout(() => {
        timerRef.current = null;
        timerStartedAtRef.current = 0;
        remainingMsRef.current = 0;
        flush({ keepalive: false });
      }, delay);
    },
    [clearCommitTimer, flush],
  );

  const schedule = useCallback(
    (key: TKey, payload: TPayload, toastId: string): boolean => {
      if (pendingRef.current) {
        if (pendingRef.current.key === key) return false;
        flush({ keepalive: false });
      }
      const next: PendingUndoableDelete<TKey, TPayload> = { key, payload, toastId };
      pendingRef.current = next;
      pausedRef.current = false;
      remainingMsRef.current = durationMsRef.current;
      if (mountedRef.current) {
        setPending(next);
      }
      startCommitTimer(durationMsRef.current);
      return true;
    },
    [flush, startCommitTimer],
  );

  const undo = useCallback(
    (key?: TKey): boolean => {
      const current = pendingRef.current;
      if (!current) return false;
      if (key !== undefined && current.key !== key) return false;

      clearCommitTimer();
      pendingRef.current = null;
      pausedRef.current = false;
      remainingMsRef.current = durationMsRef.current;
      if (mountedRef.current) {
        setPending(null);
      }
      onUndoRef.current?.(current.payload);
      return true;
    },
    [clearCommitTimer],
  );

  const flushIfToast = useCallback(
    (toastId: string | null | undefined): boolean => {
      if (!toastId || pendingRef.current?.toastId !== toastId) return false;
      return flush({ keepalive: false });
    },
    [flush],
  );

  const setToastPaused = useCallback(
    (paused: boolean, toastId: string | null) => {
      const current = pendingRef.current;
      if (!current) {
        pausedRef.current = false;
        return;
      }

      const matchesPending = toastId !== null && toastId === current.toastId;
      if (paused && matchesPending) {
        if (pausedRef.current) return;
        pausedRef.current = true;
        if (timerRef.current !== null) {
          globalThis.clearTimeout(timerRef.current);
          timerRef.current = null;
          if (timerStartedAtRef.current > 0) {
            const elapsed = Date.now() - timerStartedAtRef.current;
            remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed);
            timerStartedAtRef.current = 0;
          }
        }
        return;
      }

      // Resume when unpaused OR when a competing toast replaces the matching Undo toast.
      if (pausedRef.current) {
        pausedRef.current = false;
        startCommitTimer(remainingMsRef.current);
      }
    },
    [startCommitTimer],
  );

  const isHidden = useCallback((key: TKey): boolean => {
    return pendingRef.current?.key === key || inFlightCountsRef.current.has(key);
  }, []);

  const isInFlight = useCallback((key: TKey): boolean => {
    return inFlightCountsRef.current.has(key);
  }, []);

  const hasPending = useCallback((): boolean => {
    return pendingRef.current !== null;
  }, []);

  useEffect(() => {
    if (!active) {
      flush({ keepalive: false });
    }
  }, [active, flush]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () => {
      flush({ keepalive: true });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [flush]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flush({ keepalive: false });
    };
  }, [flush]);

  const hiddenKeys = useMemo<ReadonlySet<TKey>>(() => {
    if (!pending && inFlightKeys.size === 0) return inFlightKeys;
    const next = new Set<TKey>(inFlightKeys);
    if (pending) next.add(pending.key);
    return next;
  }, [pending, inFlightKeys]);

  return {
    pending,
    inFlightKeys,
    hiddenKeys,
    schedule,
    undo,
    flush,
    flushIfToast,
    setToastPaused,
    isHidden,
    isInFlight,
    hasPending,
  };
}
