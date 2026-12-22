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
 * Coming back to the tab polls immediately, so the first thing you see is
 * current rather than however stale it was when you left.
 */
export function usePolling(
  poll: (signal: AbortSignal) => Promise<unknown>,
  { activeMs, idleMs, isActive = false, enabled = true, initialDelayMs = 0 }: PollingOptions,
): void {
  // Held in refs so a re-render with a new callback or a changed cadence does
  // not tear down and restart the timer.
  const pollRef = useRef(poll);
  pollRef.current = poll;

  const delay = isActive || idleMs === undefined ? activeMs : idleMs;
  const delayRef = useRef(delay);
  delayRef.current = delay;

  const initialDelayRef = useRef(initialDelayMs);
  initialDelayRef.current = initialDelayMs;

  // Shared with the cadence effect below so it can pull a scheduled tick
  // forward without starting a competing chain.
  const timerRef = useRef<number | undefined>(undefined);
  const runRef = useRef<() => void>(() => {});
  const scheduledDelayRef = useRef(delay);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    // Guards against a second chain being started while a request is still
    // in flight — the in-flight one will reschedule itself when it lands.
    let running = false;
    // The very first poll runs even in a hidden tab. Pages gate their loading
    // spinner on it, and a tab restored in the background would otherwise sit
    // on that spinner until someone looked at it.
    let isFirstRun = true;
    let activeController: AbortController | null = null;

    const schedule = () => {
      window.clearTimeout(timerRef.current);
      scheduledDelayRef.current = delayRef.current;
      timerRef.current = window.setTimeout(() => void run(), delayRef.current);
    };

    const run = async () => {
      if (cancelled || running) return;
      running = true;
      try {
        if (isFirstRun || !document.hidden) {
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
          }
        }
      } finally {
        running = false;
      }
      if (cancelled) return;
      schedule();
    };

    runRef.current = () => void run();
    const startDelay = Math.max(0, initialDelayRef.current);
    if (startDelay > 0) {
      scheduledDelayRef.current = startDelay;
      timerRef.current = window.setTimeout(() => void run(), startDelay);
    } else {
      void run();
    }

    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.hidden) {
        if (isFirstRun && startDelay > 0) {
          window.clearTimeout(timerRef.current);
          timerRef.current = undefined;
        }
        return;
      }
      window.clearTimeout(timerRef.current);
      void run();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type !== "reconnect" || cancelled || document.hidden) return;
      window.clearTimeout(timerRef.current);
      void run();
    });

    return () => {
      cancelled = true;
      activeController?.abort();
      activeController = null;
      window.clearTimeout(timerRef.current);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribeTransport();
    };
  }, [enabled]);

  // A stream starting should not wait out the idle delay that was already on
  // the clock. When the cadence tightens, pull the pending tick forward to
  // whatever time is left under the new, shorter delay.
  useEffect(() => {
    if (!enabled) return;
    if (delay >= scheduledDelayRef.current) return;
    window.clearTimeout(timerRef.current);
    scheduledDelayRef.current = delay;
    timerRef.current = window.setTimeout(() => runRef.current(), delay);
  }, [delay, enabled]);
}
