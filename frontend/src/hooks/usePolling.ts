import { useEffect, useRef } from "react";

import { isTransportOffline, subscribeApiTransport } from "../api";

interface PollingOptions {
  /** Interval to use while something is actually moving. */
  activeMs: number;
  /** Interval to use when nothing is in flight. Defaults to `activeMs`. */
  idleMs?: number;
  /** Whether anything is currently worth watching closely. */
  isActive?: boolean;
  /** Set false to stop polling entirely. */
  enabled?: boolean;
  /**
   * Minimum milliseconds that must have elapsed since the last completed
   * visible poll before returning to the tab triggers an immediate poll.
   * Defaults to the active cadence (`activeMs` when active, `idleMs` when idle).
   */
  resumeMinElapsedMs?: number;
  /** Optional startup delay before the first poll tick runs. */
  initialDelayMs?: number;
}

function isCurrentlyOffline(): boolean {
  return (
    isTransportOffline() ||
    (typeof navigator !== "undefined" && navigator.onLine === false)
  );
}

/**
 * Poll while the tab is in front and online, and only while it is.
 *
 * Five things this fixes over a bare `setInterval`:
 *
 * - A backgrounded tab stops asking. Every open phone used to keep a hub
 *   conversation running against Plex, Radarr, Sonarr and qBittorrent whether
 *   or not anyone was looking at it.
 * - An offline tab pauses scheduled timers completely instead of looping
 *   against localStorage fallback snapshots every 10 seconds, and triggers one
 *   fresh fetch when connectivity recovers (`reconnect`).
 * - The next tick is scheduled only once the previous one has finished, so a
 *   slow response delays the next request instead of stacking another on top.
 * - Exactly one chain is ever alive. Returning to the tab while a request was
 *   still in flight used to start a second chain while the first one carried
 *   on scheduling itself — so the poll rate doubled on every toggle and the
 *   orphaned chain could never be cleared, because only the newest timer id
 *   was being tracked.
 * - The interval can widen when nothing is happening, and narrows again
 *   immediately when something starts, rather than waiting out the long idle
 *   delay that was already scheduled.
 *
 * Coming back to the tab polls immediately once at least `resumeMinElapsedMs`
 * (defaulting to the current cadence) has elapsed since the last completed
 * visible poll; shorter switches reschedule only the remaining delay.
 */
export function usePolling(
  poll: (signal: AbortSignal) => Promise<unknown>,
  {
    activeMs,
    idleMs,
    isActive = false,
    enabled = true,
    resumeMinElapsedMs,
    initialDelayMs = 0,
  }: PollingOptions,
): void {
  // Held in refs so a re-render with a new callback or a changed cadence does
  // not tear down and restart the timer.
  const pollRef = useRef(poll);
  pollRef.current = poll;

  const delay = isActive || idleMs === undefined ? activeMs : idleMs;
  const delayRef = useRef(delay);
  delayRef.current = delay;

  const resumeMinElapsedRef = useRef(resumeMinElapsedMs);
  resumeMinElapsedRef.current = resumeMinElapsedMs;

  const initialDelayRef = useRef(initialDelayMs);
  initialDelayRef.current = initialDelayMs;

  // Shared with the cadence effect below so it can pull a scheduled tick
  // forward without starting a competing chain.
  const timerRef = useRef<number | undefined>(undefined);
  const runRef = useRef<() => void>(() => {});
  const scheduledDelayRef = useRef(delay);
  const runningRef = useRef(false);
  const offlineRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    // Guards against a second chain being started while a request is still
    // in flight — the in-flight one will reschedule itself when it lands.
    let running = false;
    runningRef.current = false;
    // The very first poll runs even in a hidden tab. Pages gate their loading
    // spinner on it, and a tab restored in the background would otherwise sit
    // on that spinner until someone looked at it. It runs offline too: the API
    // client answers it from the saved snapshot.
    let isFirstRun = true;
    let activeController: AbortController | null = null;
    let lastCompletedAt: number | null = null;
    let pendingReconnect = false;
    offlineRef.current = isCurrentlyOffline();

    const clearPendingTimer = () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };

    const schedule = (ms = delayRef.current) => {
      clearPendingTimer();
      if (cancelled || document.hidden || offlineRef.current) return;
      scheduledDelayRef.current = ms;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        void run();
      }, ms);
    };

    const run = async () => {
      if (cancelled || running || (offlineRef.current && !isFirstRun)) return;
      running = true;
      runningRef.current = true;
      try {
        if (isFirstRun || !document.hidden) {
          const wasVisible = !document.hidden;
          isFirstRun = false;
          const controller = new AbortController();
          activeController = controller;
          try {
            await pollRef.current(controller.signal);
          } catch {
            /* One failed or aborted poll is not worth surfacing; the next one will try. */
          } finally {
            if (activeController === controller) {
              activeController = null;
            }
            if (!cancelled && !controller.signal.aborted && (wasVisible || !document.hidden)) {
              lastCompletedAt = Date.now();
            }
          }
        }
      } finally {
        running = false;
        if (!cancelled) {
          runningRef.current = false;
        }
      }
      if (cancelled || document.hidden || offlineRef.current) return;
      schedule();
    };

    runRef.current = () => void run();
    const startDelay = Math.max(0, initialDelayRef.current);
    if (startDelay > 0) {
      schedule(startDelay);
    } else {
      void run();
    }

    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.hidden) {
        clearPendingTimer();
        return;
      }
      if (offlineRef.current || running) return;
      if (pendingReconnect) {
        pendingReconnect = false;
        clearPendingTimer();
        void run();
        return;
      }
      if (lastCompletedAt !== null) {
        const minElapsed = resumeMinElapsedRef.current ?? delayRef.current;
        const elapsed = Math.max(0, Date.now() - lastCompletedAt);
        if (elapsed < minElapsed) {
          schedule(Math.max(0, delayRef.current - elapsed));
          return;
        }
      }
      clearPendingTimer();
      void run();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const onBrowserOffline = () => {
      if (cancelled) return;
      offlineRef.current = true;
      clearPendingTimer();
    };
    const hasWindowEvents =
      typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (hasWindowEvents) {
      window.addEventListener("offline", onBrowserOffline);
    }

    const unsubscribeTransport = subscribeApiTransport((event) => {
      if (cancelled) return;
      if (event.type !== "reconnect") {
        if (event.type === "offline") {
          offlineRef.current = true;
          clearPendingTimer();
        } else if (event.type === "online") {
          const wasOffline = offlineRef.current;
          offlineRef.current = false;
          if (wasOffline && !running && timerRef.current === undefined && !document.hidden) {
            schedule();
          }
        }
        return;
      }
      offlineRef.current = false;
      if (document.hidden) {
        pendingReconnect = true;
        clearPendingTimer();
        return;
      }
      pendingReconnect = false;
      clearPendingTimer();
      void run();
    });

    return () => {
      cancelled = true;
      runningRef.current = false;
      activeController?.abort();
      activeController = null;
      clearPendingTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (hasWindowEvents && typeof window.removeEventListener === "function") {
        window.removeEventListener("offline", onBrowserOffline);
      }
      unsubscribeTransport();
    };
  }, [enabled]);

  // A stream starting should not wait out the idle delay that was already on
  // the clock. When the cadence tightens, pull the pending tick forward to
  // whatever time is left under the new, shorter delay.
  useEffect(() => {
    if (
      !enabled ||
      document.hidden ||
      offlineRef.current ||
      runningRef.current ||
      timerRef.current === undefined
    ) {
      return;
    }
    if (delay >= scheduledDelayRef.current) return;
    window.clearTimeout(timerRef.current);
    scheduledDelayRef.current = delay;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      runRef.current();
    }, delay);
  }, [delay, enabled]);
}
