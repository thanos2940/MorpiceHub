import { useEffect, useState } from "react";

/**
 * Keeps an element mounted for `exitMs` after `show` turns false so it can
 * play an exit transition. Returns whether to render it and whether it is
 * currently leaving.
 */
export function usePresence(show: boolean, exitMs: number): { mounted: boolean; leaving: boolean } {
  const [mounted, setMounted] = useState(show);

  useEffect(() => {
    if (show) {
      setMounted(true);
      return;
    }
    const id = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(id);
  }, [show, exitMs]);

  return { mounted: show || mounted, leaving: !show && mounted };
}
