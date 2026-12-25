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

export interface UndoCoordinatorHandle {
  flushByToastId: (toastId: string | null | undefined) => boolean;
  setToastPaused: (paused: boolean, toastId: string | null) => void;
  flushAll: (options?: { keepalive?: boolean }) => boolean;
}

export interface UndoCoordinatorBridge {
  get: <T extends UndoCoordinatorHandle = UndoCoordinatorHandle>() => T | null;
  register: <T extends UndoCoordinatorHandle>(coordinator: T) => T;
}

const DEFAULT_TOAST_CONTEXT: ToastContextValue = {
  showToast: (toast) => toast.id ?? `toast-noop-${Date.now()}`,
  dismissToast: () => {},
  clearToasts: () => {},
};

const ToastContext = createContext<ToastContextValue>(DEFAULT_TOAST_CONTEXT);
const UndoCoordinatorBridgeContext = createContext<UndoCoordinatorBridge | null>(null);

let toastSeq = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const auth = useOptionalAuth();
  const showDiagnostics = auth?.user?.role === "admin";
  const showDiagnosticsRef = useRef(showDiagnostics);
  showDiagnosticsRef.current = showDiagnostics;

  const coordinatorRef = useRef<UndoCoordinatorHandle | null>(null);
  const undoBridge = useMemo<UndoCoordinatorBridge>(
    () => ({
      get: <T extends UndoCoordinatorHandle = UndoCoordinatorHandle>() =>
        coordinatorRef.current as T | null,
      register: <T extends UndoCoordinatorHandle>(next: T): T => {
        if (!coordinatorRef.current) {
          coordinatorRef.current = next;
        }
        return coordinatorRef.current as T;
      },
    }),
    [],
  );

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
    const coordinator = coordinatorRef.current;
    if (coordinator) {
      coordinator.flushByToastId(current.id);
    }
    dismissToast(current.id);
  }, [dismissToast]);

  const handlePauseChange = useCallback((paused: boolean, toastId: string | null) => {
    const coordinator = coordinatorRef.current;
    if (coordinator) {
      coordinator.setToastPaused(paused, toastId);
    }
  }, []);

  // Flush any pending undoable deletes with keepalive: true when the tab closes.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () => {
      coordinatorRef.current?.flushAll({ keepalive: true });
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  // Clear user-scoped toasts and flush pending undoable deletes on sign-out.
  const prevUserRef = useRef(auth?.user ?? null);
  useEffect(() => {
    const currentUser = auth?.user ?? null;
    if (prevUserRef.current !== null && currentUser === null) {
      coordinatorRef.current?.flushAll({ keepalive: false });
      clearToasts();
    }
    prevUserRef.current = currentUser;
  }, [auth?.user, clearToasts]);

  const value = useMemo<ToastContextValue>(
    () => ({ showToast, dismissToast, clearToasts }),
    [showToast, dismissToast, clearToasts],
  );

  return (
    <UndoCoordinatorBridgeContext.Provider value={undoBridge}>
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
    </UndoCoordinatorBridgeContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

export function useUndoCoordinatorBridge(): UndoCoordinatorBridge | null {
  return useContext(UndoCoordinatorBridgeContext);
}

export function useUndoCoordinator(): UndoCoordinatorHandle | null {
  return useContext(UndoCoordinatorBridgeContext)?.get() ?? null;
}
