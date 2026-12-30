import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type BusyKey = string | number;

export interface PerKeyBusy {
  /** True while an action started with this key is still in flight. */
  isBusy: (key: BusyKey) => boolean;
  /** True while any key is in flight. */
  hasAnyBusy: boolean;
  /**
   * Run `fn` with `key` marked busy until it settles. A repeat call for a key
   * already in flight is ignored and resolves to `undefined`; other keys are
   * never blocked. Rejections propagate after the key is released.
   */
  runWithKey: <T>(key: BusyKey, fn: () => Promise<T> | T) => Promise<T | undefined>;
}

/**
 * Busy state for lists of independent rows. A single `busyId` drops or
 * unlocks the wrong row as soon as two actions overlap; this keeps every
 * in-flight key. The ref is the source of truth, so a second tap in the same
 * frame (before React re-renders the disabled button) is ignored too.
 */
export function usePerKeyBusy(): PerKeyBusy {
  const inFlightRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runWithKey = useCallback(
    async <T>(key: BusyKey, fn: () => Promise<T> | T): Promise<T | undefined> => {
      const id = String(key);
      const inFlight = inFlightRef.current;
      if (inFlight.has(id)) return undefined;
      const publish = () => {
        if (mountedRef.current) setBusyKeys(new Set(inFlight));
      };
      inFlight.add(id);
      publish();
      try {
        return await fn();
      } finally {
        inFlight.delete(id);
        publish();
      }
    },
    [],
  );

  const isBusy = useCallback((key: BusyKey) => busyKeys.has(String(key)), [busyKeys]);

  return useMemo(
    () => ({ isBusy, hasAnyBusy: busyKeys.size > 0, runWithKey }),
    [isBusy, busyKeys, runWithKey],
  );
}
