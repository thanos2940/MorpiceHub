import { useEffect } from "react";

import { useLiveAnnouncer } from "./LiveAnnouncer";
import type { ToastData } from "./Toast";

/**
 * Fallback rendered inside `ChunkErrorBoundary` (`variant="silent"`) when the
 * lazy `Toast` chunk fails to load: preserves screen-reader announcements via
 * the root `LiveAnnouncer` without crashing the shell or chat thread.
 */
export function SilentToastAnnouncer({ toast }: { toast: ToastData | null }) {
  const { announce } = useLiveAnnouncer();

  useEffect(() => {
    if (!toast) return;
    const title = toast.title.trim();
    const message = toast.message.trim();
    const text =
      title && message
        ? title === message
          ? title
          : /[.!?…]$/.test(title)
            ? `${title} ${message}`
            : `${title}. ${message}`
        : title || message;
    if (!text) return;
    announce(text, toast.type === "error" ? "assertive" : "polite");
  }, [toast?.id, toast?.type, toast?.title, toast?.message, announce]);

  return null;
}
