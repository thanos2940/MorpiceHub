import { useCallback, useEffect, useRef, useState } from "react";

export interface ChatRequestClaim {
  epoch: number;
  controller: AbortController;
  signal: AbortSignal;
}

export interface ChatRequestBeginOptions {
  /** Whether this transition should mark the chat as busy (default: true). */
  busy?: boolean;
}

export interface ChatRequestLifecycle {
  /** Reactive busy flag for rendering composer and stop controls. */
  busy: boolean;
  /** Synchronous busy read that preserves stable callback identities. */
  isBusy: () => boolean;
  /**
   * Claim ownership of a new exclusive chat operation.
   * Advances the monotonic epoch, aborts any prior active controller, installs
   * a fresh AbortController, and updates busy state.
   */
  begin: (options?: ChatRequestBeginOptions) => ChatRequestClaim;
  /**
   * Abort any active controller, advance the monotonic epoch so in-flight
   * callbacks become stale, and clear busy state.
   */
  abort: () => number;
  /** Returns true iff `epoch` is still the active request epoch. */
  isCurrent: (epoch: number) => boolean;
  /** Synchronous read of the current monotonic request epoch. */
  getEpoch: () => number;
  /**
   * Release busy state and active controller ownership iff `epoch` is still
   * current. Returns true when ownership was released.
   */
  finish: (epoch: number) => boolean;
}

/**
 * Centralizes exclusive chat operation ownership behind a monotonic epoch
 * counter and a single active AbortController.
 *
 * Every exposed method has a stable identity across renders so memoized
 * message lists and history items keep their React.memo bail-outs.
 */
export function useChatRequestLifecycle(): ChatRequestLifecycle {
  const [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  const epochRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const isBusy = useCallback(() => busyRef.current, []);

  const isCurrent = useCallback((epoch: number) => epochRef.current === epoch, []);

  const getEpoch = useCallback(() => epochRef.current, []);

  const begin = useCallback((options?: ChatRequestBeginOptions): ChatRequestClaim => {
    const nextBusy = options?.busy ?? true;
    const prevController = controllerRef.current;
    const epoch = ++epochRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    busyRef.current = nextBusy;
    setBusyState(nextBusy);
    prevController?.abort();
    return { epoch, controller, signal: controller.signal };
  }, []);

  const abort = useCallback((): number => {
    const prevController = controllerRef.current;
    const epoch = ++epochRef.current;
    controllerRef.current = null;
    busyRef.current = false;
    setBusyState(false);
    prevController?.abort();
    return epoch;
  }, []);

  const finish = useCallback((epoch: number): boolean => {
    if (epochRef.current !== epoch) return false;
    controllerRef.current = null;
    busyRef.current = false;
    setBusyState(false);
    return true;
  }, []);

  useEffect(() => {
    return () => {
      const prevController = controllerRef.current;
      epochRef.current += 1;
      controllerRef.current = null;
      busyRef.current = false;
      prevController?.abort();
    };
  }, []);

  return {
    busy,
    isBusy,
    begin,
    abort,
    isCurrent,
    getEpoch,
    finish,
  };
}
