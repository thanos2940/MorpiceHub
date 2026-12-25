import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { useUndoCoordinatorBridge } from "../components/ToastProvider";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";
import { UndoCoordinator, type UndoScopeHandlers } from "../utils/undoCoordinator";

export interface PendingUndoableDelete<TKey extends string | number, TPayload> {
  key: TKey;
  payload: TPayload;
  toastId: string;
}

export interface UseUndoableDeleteOptions<TPayload> {
  /**
   * Stable coordinator scope (e.g. `"watchlist"` or `"conversation"`).
   * When provided inside `ToastProvider`, pending deletes and commit timers
   * live in the root `UndoCoordinator` and survive page unmounts / tab switches.
   */
  scope?: string;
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
   * Called synchronously when a pending item transitions to committing
   * (e.g. timer expiry or explicit flush), allowing the caller to clear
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
const LOCAL_SCOPE = "local";

/**
 * Shared undoable-delete state machine decoupled from Toast visibility.
 *
 * When given a `scope` inside `ToastProvider`, delegates pending state, timers,
 * pause/resume, `pagehide` flushing, and sign-out cleanup to the root
 * `UndoCoordinator` so pending deletes keep their full 10-second Undo window
 * across tab switches and page unmounts. Without a `scope` or outside
 * `ToastProvider`, falls back to a hook-local coordinator that flushes on
 * unmount and `pagehide`.
 */
export function useUndoableDelete<TKey extends string | number, TPayload>({
  scope,
  durationMs = DEFAULT_DURATION_MS,
  active = true,
  commit,
  onUndo,
  onCommitSuccess,
  onCommitError,
  onFlush,
}: UseUndoableDeleteOptions<TPayload>): UseUndoableDeleteResult<TKey, TPayload> {
  const undoBridge = useUndoCoordinatorBridge();
  const isRootScoped = Boolean(undoBridge && scope);

  const localCoordinatorRef = useRef<UndoCoordinator | null>(null);
  let coordinator: UndoCoordinator;
  if (isRootScoped) {
    coordinator =
      undoBridge!.get<UndoCoordinator>() ??
      undoBridge!.register(new UndoCoordinator());
  } else {
    if (!localCoordinatorRef.current) {
      localCoordinatorRef.current = new UndoCoordinator();
    }
    coordinator = localCoordinatorRef.current;
  }
  const resolvedScope = isRootScoped ? scope! : LOCAL_SCOPE;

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

  const snapshot = useSyncExternalStore(
    useCallback(
      (listener) => coordinator.subscribe(resolvedScope, listener),
      [coordinator, resolvedScope],
    ),
    useCallback(
      () => coordinator.getSnapshot<TKey, TPayload>(resolvedScope),
      [coordinator, resolvedScope],
    ),
    useCallback(
      () => coordinator.getSnapshot<TKey, TPayload>(resolvedScope),
      [coordinator, resolvedScope],
    ),
  );

  // Keep live handlers registered while mounted so mounted pages receive
  // state updates, and clear them on unmount so the coordinator falls back to
  // the route-independent handlers captured at schedule time.
  useEffect(() => {
    const liveHandlers: UndoScopeHandlers<TPayload> = {
      commit: (payload, options) => commitRef.current(payload, options),
      onUndo: (payload) => onUndoRef.current?.(payload),
      onCommitSuccess: (payload) => onCommitSuccessRef.current?.(payload),
      onCommitError: (payload, error) => onCommitErrorRef.current?.(payload, error),
      onFlush: (toastId) => onFlushRef.current?.(toastId),
    };
    coordinator.setLiveHandlers(resolvedScope, liveHandlers);
    return () => {
      coordinator.setLiveHandlers(resolvedScope, null);
    };
  }, [coordinator, resolvedScope]);

  const flush = useCallback(
    (options?: { keepalive?: boolean }): boolean => {
      return coordinator.flush(resolvedScope, options);
    },
    [coordinator, resolvedScope],
  );

  const schedule = useCallback(
    (key: TKey, payload: TPayload, toastId: string): boolean => {
      const capturedHandlers: UndoScopeHandlers<TPayload> = {
        commit: commitRef.current,
        onUndo: onUndoRef.current,
        onCommitSuccess: onCommitSuccessRef.current,
        onCommitError: onCommitErrorRef.current,
        onFlush: onFlushRef.current,
      };
      return coordinator.schedule(
        resolvedScope,
        key,
        payload,
        toastId,
        durationMsRef.current,
        capturedHandlers,
      );
    },
    [coordinator, resolvedScope],
  );

  const undo = useCallback(
    (key?: TKey): boolean => {
      return coordinator.undo(resolvedScope, key);
    },
    [coordinator, resolvedScope],
  );

  const flushIfToast = useCallback(
    (toastId: string | null | undefined): boolean => {
      return coordinator.flushIfToast(resolvedScope, toastId);
    },
    [coordinator, resolvedScope],
  );

  const setToastPaused = useCallback(
    (paused: boolean, toastId: string | null) => {
      coordinator.setToastPaused(paused, toastId, resolvedScope);
    },
    [coordinator, resolvedScope],
  );

  const isHidden = useCallback(
    (key: TKey): boolean => coordinator.isHidden(resolvedScope, key),
    [coordinator, resolvedScope],
  );

  const isInFlight = useCallback(
    (key: TKey): boolean => coordinator.isInFlight(resolvedScope, key),
    [coordinator, resolvedScope],
  );

  const hasPending = useCallback(
    (): boolean => coordinator.hasPending(resolvedScope),
    [coordinator, resolvedScope],
  );

  useEffect(() => {
    if (!active) {
      flush({ keepalive: false });
    }
  }, [active, flush]);

  // Only standalone (non-root-scoped) hooks own their own pagehide and unmount flush.
  // Root-scoped hooks rely on ToastProvider's global pagehide and sign-out flushes.
  useEffect(() => {
    if (isRootScoped || typeof window === "undefined") return;
    const onPageHide = () => {
      flush({ keepalive: true });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [isRootScoped, flush]);

  useEffect(() => {
    if (isRootScoped) return;
    return () => {
      flush({ keepalive: false });
    };
  }, [isRootScoped, flush]);

  const { pending, inFlightKeys } = snapshot;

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
