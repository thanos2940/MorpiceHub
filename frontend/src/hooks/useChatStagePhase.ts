import { useEffect, useRef, useState } from "react";

/**
 * Page-level mood of the Assistant thread, driving the immersive stage
 * (`ChatStage` in components/ChatEffects.tsx):
 *
 * - `idle`      — nothing in flight; the stage is unmounted and the calm app
 *                 ambient shows through.
 * - `thinking`  — a request is in flight and no answer text has arrived yet:
 *                 full swirl, rising sparks, breathing horizon.
 * - `answering` — answer text is streaming: the swirl dims and sinks so the
 *                 words take over.
 * - `settling`  — the request just finished: everything fades back to the
 *                 normal background over `CHAT_STAGE_SETTLE_MS`.
 */
export type ChatStagePhase = "idle" | "thinking" | "answering" | "settling";

/** Matches the `.chat-stage` opacity transition in index.css. */
export const CHAT_STAGE_SETTLE_MS = 1600;

export function resolveChatStagePhase(
  busy: boolean,
  hasReplyContent: boolean,
  settling: boolean,
): ChatStagePhase {
  if (busy) return hasReplyContent ? "answering" : "thinking";
  return settling ? "settling" : "idle";
}

/**
 * Derives the stage phase from the request lifecycle. `invokeKey` increments
 * every time a new request starts so the spark burst can replay even when a
 * follow-up is sent while the previous answer is still settling.
 */
export function useChatStagePhase(busy: boolean, hasReplyContent: boolean) {
  const [settling, setSettling] = useState(false);
  const [invokeKey, setInvokeKey] = useState(0);
  const wasBusyRef = useRef(busy);

  useEffect(() => {
    if (busy === wasBusyRef.current) return undefined;
    wasBusyRef.current = busy;
    if (busy) {
      setSettling(false);
      setInvokeKey((key) => key + 1);
      return undefined;
    }
    setSettling(true);
    const timer = window.setTimeout(() => setSettling(false), CHAT_STAGE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [busy]);

  return { phase: resolveChatStagePhase(busy, hasReplyContent, settling), invokeKey };
}
