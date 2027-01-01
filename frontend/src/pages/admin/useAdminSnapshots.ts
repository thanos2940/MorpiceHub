import { useRef } from "react";

import { getOfflineSnapshotMeta } from "../../api";
import { useSnapshotSavedAt } from "../../hooks/useSnapshotSavedAt";
import type { Tab } from "./types";

type SnapshotTab = Exclude<Tab, "downloads">;
type SnapshotClock = ReturnType<typeof useSnapshotSavedAt>;

export interface AdminSnapshots {
  savedAt: (tab: Tab) => number | null;
  note: (tab: Tab, payload: unknown) => void;
}

const seed = (payload: unknown) => () =>
  payload ? (getOfflineSnapshotMeta(payload)?.savedAt ?? Date.now()) : null;

/**
 * One freshness clock per admin tab, so the offline notice describes the data
 * on screen rather than whichever tab happened to load last.
 */
export function useAdminSnapshots(
  initial: Partial<Record<SnapshotTab, unknown>>,
  downloads: SnapshotClock,
): AdminSnapshots {
  const clocks: Record<Tab, SnapshotClock> = {
    escalations: useSnapshotSavedAt(seed(initial.escalations)),
    approvals: useSnapshotSavedAt(seed(initial.approvals)),
    requests: useSnapshotSavedAt(seed(initial.requests)),
    streams: useSnapshotSavedAt(seed(initial.streams)),
    integrations: useSnapshotSavedAt(seed(initial.integrations)),
    users: useSnapshotSavedAt(seed(initial.users)),
    quotas: useSnapshotSavedAt(seed(initial.quotas)),
    mutations: useSnapshotSavedAt(seed(initial.mutations)),
    downloads,
  };
  const clocksRef = useRef(clocks);
  clocksRef.current = clocks;
  const apiRef = useRef<AdminSnapshots | null>(null);
  apiRef.current ??= {
    savedAt: (tab) => clocksRef.current[tab][0],
    note: (tab, payload) => clocksRef.current[tab][1](payload),
  };
  return apiRef.current;
}
