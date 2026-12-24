import { useEffect, useRef } from "react";

import { subscribeApiTransport } from "../api";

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

/**
 * Poll while the tab is in front, and only while it is.
 *
 * Four things this fixes over a bare `setInterval`:
 *
 * - A backgrounded tab stops asking. Every open phone used to keep a hub
 *   conversation running against Plex, Radarr, Sonarr and qBittorrent whether
 *   or not anyone was looking at it.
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

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    // Guards against a second chain being started while a request is still
    // in flight — the in-flight one will reschedule itself when it lands.
    let running = false;
    runningRef.current = false;
    // The very first poll runs even in a hidden tab. Pages gate their loading
    // spinner on it, and a tab restored in the background would otherwise sit
    // on that spinner until someone looked at it.
    let isFirstRun = true;
    let activeController: AbortController | null = null;
    let lastCompletedAt: number | null = null;

    const schedule = (ms = delayRef.current) => {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (cancelled || document.hidden) return;
      scheduledDelayRef.current = ms;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        void run();
      }, ms);
    };

    const run = async () => {
      if (cancelled || running) return;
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
      if (cancelled || document.hidden) return;
      schedule();
    };

    runRef.current = () => void run();
    const startDelay = Math.max(0, initialDelayRef.current);
    if (startDelay > 0) {
      if (!document.hidden) {
        scheduledDelayRef.current = startDelay;
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined;
          void run();
        }, startDelay);
      }
    } else {
      void run();
    }

    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.hidden) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
        return;
      }
      if (running) return;
      if (lastCompletedAt !== null) {
        const minElapsed = resumeMinElapsedRef.current ?? delayRef.current;
        const elapsed = Math.max(0, Date.now() - lastCompletedAt);
        if (elapsed < minElapsed) {
          schedule(Math.max(0, delayRef.current - elapsed));
          return;
        }
      }
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      void run();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type !== "reconnect" || cancelled || document.hidden) return;
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      void run();
    });

    return () => {
      cancelled = true;
      runningRef.current = false;
      activeController?.abort();
      activeController = null;
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribeTransport();
    };
  }, [enabled]);

  // A stream starting should not wait out the idle delay that was already on
  // the clock. When the cadence tightens, pull the pending tick forward to
  // whatever time is left under the new, shorter delay.
  useEffect(() => {
    if (!enabled || document.hidden || runningRef.current || timerRef.current === undefined) return;
    if (delay >= scheduledDelayRef.current) return;
    window.clearTimeout(timerRef.current);
    scheduledDelayRef.current = delay;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      runRef.current();
    }, delay);
  }, [delay, enabled]);
}
