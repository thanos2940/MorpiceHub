import { useCallback, useRef, useState } from "react";

import { getOfflineSnapshotMeta } from "../api";

/**
 * Track when the data on screen was last known to be true, for "Saved
 * snapshot · Updated 12 min ago". Live responses only move the clock: they
 * must not re-render the page on every unchanged poll. A snapshot served
 * offline does re-render, because the label is visible then.
 */
export function useSnapshotSavedAt(
  initial: number | null | (() => number | null),
): [savedAt: number | null, note: (payload: unknown) => void] {
  const ref = useRef<number | null | undefined>(undefined);
  if (ref.current === undefined) {
    ref.current = typeof initial === "function" ? initial() : initial;
  }
  const [, rerender] = useState(0);
  const note = useCallback((payload: unknown) => {
    const meta = getOfflineSnapshotMeta(payload);
    ref.current = meta?.savedAt ?? Date.now();
    if (meta) rerender((n) => n + 1);
  }, []);
  return [ref.current, note];
}
