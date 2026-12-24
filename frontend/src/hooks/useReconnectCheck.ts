import { useEffect } from "react";

/** How often to ask the hub whether it is back while it cannot be reached. */
export const RECONNECT_CHECK_MS = 10_000;

/**
 * Notice when an unreachable hub is back.
 *
 * Views stop polling while offline, and the browser's own "online" event only
 * covers the device's connection. When the hub restarts (every update does),
 * the phone never goes offline, so something still has to ask. This is that
 * one light request: a successful `refresh` broadcasts a reconnect and each
 * view then reloads once. It rests while the tab is hidden.
 */
export function useReconnectCheck(offline: boolean, refresh: () => Promise<void>): void {
  useEffect(() => {
    if (!offline) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void check(), RECONNECT_CHECK_MS);
    };
    const check = async () => {
      if (document.hidden) return; // resumed by visibilitychange
      if (navigator.onLine !== false) await refresh();
      if (!cancelled) schedule();
    };
    const onVisibilityChange = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void check();
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [offline, refresh]);
}
