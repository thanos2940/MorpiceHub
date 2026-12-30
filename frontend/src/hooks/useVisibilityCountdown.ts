import { useEffect, useState } from "react";

/** Whole seconds left until `deadline` (epoch ms), never negative. */
export function getRemainingSeconds(
  deadline: number | null | undefined,
  now: number = Date.now(),
): number {
  if (typeof deadline !== "number" || !Number.isFinite(deadline)) return 0;
  return Math.max(0, Math.ceil((deadline - now) / 1_000));
}

/**
 * Seconds left until an epoch-ms deadline, re-rendering once a second.
 *
 * The value always comes from the deadline rather than from counting ticks, so
 * throttled timers cannot make it drift. The interval stops while the page is
 * hidden and once the deadline passes; `visibilitychange` resyncs it.
 */
export function useVisibilityCountdown(deadline: number | null | undefined): number {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (getRemainingSeconds(deadline) <= 0) return;

    let timer: ReturnType<typeof globalThis.setInterval> | null = null;

    const stop = () => {
      if (timer === null) return;
      globalThis.clearInterval(timer);
      timer = null;
    };
    const tick = () => {
      if (getRemainingSeconds(deadline) <= 0) stop();
      setTick((n) => n + 1);
    };
    const start = () => {
      if (timer !== null || getRemainingSeconds(deadline) <= 0) return;
      timer = globalThis.setInterval(tick, 1_000);
    };

    if (typeof document === "undefined") {
      start();
      return stop;
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stop();
        return;
      }
      start();
      setTick((n) => n + 1);
    };

    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [deadline]);

  return getRemainingSeconds(deadline);
}
