import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import {
  api,
  type PulseBadges,
  type PulseLiveTick,
  type PulseResponse,
  type PulseRev,
} from "../api";
import { usePolling } from "./usePolling";

/** Cadence until the server names one, and the base for error backoff. */
export const PULSE_DEFAULT_MS = 15_000;
/** Bounds on the server's `next_ms`, so a bad value can't spin or stall the app. */
export const PULSE_MIN_MS = 2_000;
export const PULSE_MAX_MS = 120_000;
/** Lets the first screen's own requests go first. */
export const PULSE_INITIAL_DELAY_MS = 1_500;

const NO_BADGES: PulseBadges = { subtitles_unseen: 0, attention: 0 };
const NO_LIVE: PulseLiveTick[] = [];

export interface PulseSnapshot {
  /** Null until the first pulse lands. */
  data: PulseResponse | null;
  /** When `data` arrived (client clock). */
  receivedAt: number | null;
  /** Failed polls since the last good one. */
  failures: number;
}

const EMPTY: PulseSnapshot = { data: null, receivedAt: null, failures: 0 };

export interface PulseStore {
  getSnapshot: () => PulseSnapshot;
  subscribe: (listener: () => void) => () => void;
  receive: (data: PulseResponse) => void;
  fail: () => void;
  /** Zero the subtitles badge once they have been seen, ahead of the next pulse. */
  clearSubtitlesUnseen: () => void;
  reset: () => void;
  /** Ask for a pulse now. Does nothing while polling is paused. */
  refresh: () => void;
  /** Set while polling runs. */
  setRefresher: (refresher: (() => void) | null) => void;
}

/** Keep the previous object when nothing in it changed, so its readers don't re-render. */
function reuse<T>(prev: T | undefined, next: T): T {
  return prev !== undefined && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

export function createPulseStore(): PulseStore {
  let snapshot = EMPTY;
  let refresher: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const set = (next: PulseSnapshot) => {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    receive: (data) => {
      const prev = snapshot.data ?? undefined;
      set({
        data: {
          ...data,
          rev: reuse(prev?.rev, data.rev),
          badges: reuse(prev?.badges, data.badges),
          live: reuse(prev?.live, data.live),
        },
        receivedAt: Date.now(),
        failures: 0,
      });
    },
    fail: () => set({ ...snapshot, failures: snapshot.failures + 1 }),
    clearSubtitlesUnseen: () => {
      const { data } = snapshot;
      if (!data || data.badges.subtitles_unseen === 0) return;
      set({ ...snapshot, data: { ...data, badges: { ...data.badges, subtitles_unseen: 0 } } });
    },
    reset: () => set(EMPTY),
    refresh: () => refresher?.(),
    setRefresher: (next) => {
      refresher = next;
    },
  };
}

/** Wait before the next poll: the server's pace, doubling for each failure in a row. */
export function nextPulseDelay(nextMs: number | undefined, failures = 0): number {
  const base =
    typeof nextMs === "number" && Number.isFinite(nextMs) && nextMs > 0
      ? Math.min(PULSE_MAX_MS, Math.max(PULSE_MIN_MS, nextMs))
      : PULSE_DEFAULT_MS;
  return Math.min(PULSE_MAX_MS, base * 2 ** Math.min(failures, 10));
}

/**
 * The app's one pulse timer. `usePolling` rests it while the tab is hidden or
 * the hub is unreachable, asks again at once when either ends, and never lets
 * two requests or timers overlap.
 */
export function usePulsePolling(store: PulseStore): void {
  const readDelay = () => {
    const { data, failures } = store.getSnapshot();
    return nextPulseDelay(data?.next_ms, failures);
  };
  const activeMs = useSyncExternalStore(store.subscribe, readDelay, readDelay);

  usePolling(
    async (signal) => {
      try {
        const data = await api.pulse({ signal });
        if (!signal.aborted) store.receive(data);
      } catch {
        if (!signal.aborted) store.fail();
      }
    },
    { activeMs, resumeMinElapsedMs: 0, initialDelayMs: PULSE_INITIAL_DELAY_MS },
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    store.setRefresher(() => {
      api.pulse({ signal }).then(
        (data) => {
          if (!signal.aborted) store.receive(data);
        },
        () => {
          /* The timer is still running and owns retries. */
        },
      );
    });
    return () => {
      controller.abort();
      store.setRefresher(null);
    };
  }, [store]);
}

/** Holds the timer apart from the provider, so a change of pace re-renders only this. */
function PulsePoller({ store }: { store: PulseStore }) {
  usePulsePolling(store);
  return null;
}

const PulseContext = createContext<PulseStore | null>(null);
/** What readers outside a provider see: no data, never updated. */
const DETACHED_STORE = createPulseStore();

/**
 * Owns the app's single `GET /api/pulse` timer. Mounted once, by `Layout`;
 * screens read it through the hooks below instead of polling for themselves.
 */
export function PulseProvider({
  userId,
  paused = false,
  children,
}: {
  /** Polls while set. A different user starts from an empty snapshot. */
  userId: number | string | null | undefined;
  paused?: boolean;
  children: ReactNode;
}) {
  const [store] = useState(createPulseStore);

  useEffect(() => () => store.reset(), [store, userId]);

  const polling = userId !== null && userId !== undefined && !paused;
  return createElement(
    PulseContext.Provider,
    { value: store },
    polling ? createElement(PulsePoller, { key: userId, store }) : null,
    children,
  );
}

export function usePulseStore(): PulseStore {
  return useContext(PulseContext) ?? DETACHED_STORE;
}

/**
 * Read one part of the pulse, re-rendering only when that part changes.
 * `selector` must return a value held in the snapshot, or a primitive.
 */
export function usePulseSelector<T>(selector: (snapshot: PulseSnapshot) => T): T {
  const store = usePulseStore();
  const read = () => selector(store.getSnapshot());
  return useSyncExternalStore(store.subscribe, read, read);
}

/** The whole snapshot. Re-renders on every pulse; prefer the narrower hooks. */
export function usePulse(): PulseSnapshot & { refresh: () => void } {
  const store = usePulseStore();
  const snapshot = usePulseSelector((s) => s);
  return { ...snapshot, refresh: store.refresh };
}

export function usePulseBadges(): PulseBadges {
  return usePulseSelector((s) => s.data?.badges ?? NO_BADGES);
}

/** Changes when a domain's data does, so a screen can refetch only then. */
export function usePulseRev(domain: keyof PulseRev): string | null {
  return usePulseSelector((s) => s.data?.rev[domain] ?? null);
}

export function usePulseLive(): PulseLiveTick[] {
  return usePulseSelector((s) => s.data?.live ?? NO_LIVE);
}
