import { useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

/** Words per second the reveal never drops below while text is waiting. */
export const SMOOTH_REVEAL_BASE_WPS = 26;
/** The reveal speeds up so the backlog is never more than about this far behind. */
export const SMOOTH_REVEAL_CATCHUP_S = 0.9;
/** How long word animations keep running after the last word is shown. */
export const SMOOTH_REVEAL_LINGER_MS = 650;

/**
 * Returns the index just past the next `count` words of `text` after `from`,
 * including the whitespace that follows each word, so a reveal always stops
 * on a word boundary and never shows half a word.
 */
export function advanceWords(text: string, from: number, count: number): number {
  let i = from;
  let remaining = count;
  const n = text.length;
  while (remaining > 0 && i < n) {
    while (i < n && /\s/.test(text[i])) i += 1;
    while (i < n && !/\s/.test(text[i])) i += 1;
    while (i < n && /\s/.test(text[i])) i += 1;
    remaining -= 1;
  }
  return i;
}

/** Number of whitespace-separated words in `text` from `from` to the end. */
export function countWords(text: string, from: number): number {
  const rest = text.slice(from).trim();
  return rest ? rest.split(/\s+/).length : 0;
}

/**
 * Smooths a streamed answer so it flows in at a steady, readable pace instead
 * of jumping forward in network-sized bursts.
 *
 * While `streaming` (or while text is still waiting to be shown) words are
 * released on animation frames at `SMOOTH_REVEAL_BASE_WPS`, speeding up when
 * a backlog builds so the reveal is never more than about
 * `SMOOTH_REVEAL_CATCHUP_S` behind the network. `revealing` stays true a moment
 * after the last word so its entrance animation can finish before the caller
 * swaps to the final, unanimated render.
 *
 * Text that was already complete when the component mounted (history) and
 * users who prefer reduced motion get the full text at once.
 */
export function useSmoothReveal(
  text: string,
  streaming: boolean,
): { shown: string; revealing: boolean } {
  const reduced = usePrefersReducedMotion();
  const [shownLen, setShownLen] = useState(() => (streaming && !reduced ? 0 : text.length));
  const [lingering, setLingering] = useState(false);
  const textRef = useRef(text);
  textRef.current = text;
  const shownRef = useRef(shownLen);
  shownRef.current = shownLen;

  // If the text was replaced rather than extended (retry, edit), never show a
  // stale prefix longer than the new text.
  const effectiveLen = Math.min(shownLen, text.length);
  const caughtUp = reduced || effectiveLen >= text.length;

  useEffect(() => {
    if (!reduced) return;
    shownRef.current = textRef.current.length;
    setShownLen(textRef.current.length);
    setLingering(false);
  }, [reduced]);

  useEffect(() => {
    if (caughtUp) return;
    let raf = 0;
    let last = 0;
    let budget = 0;
    const tick = (now: number) => {
      const target = textRef.current;
      const from = Math.min(shownRef.current, target.length);
      if (from >= target.length) return;
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
      last = now;
      const backlog = countWords(target, from);
      const wps = Math.max(SMOOTH_REVEAL_BASE_WPS, backlog / SMOOTH_REVEAL_CATCHUP_S);
      budget += wps * dt;
      const whole = Math.floor(budget);
      if (whole > 0) {
        budget -= whole;
        const next = advanceWords(target, from, whole);
        shownRef.current = next;
        setShownLen(next);
        if (next >= target.length) return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [caughtUp]);

  // Keep animating for a beat after the reply settles so the last words
  // finish fading instead of snapping to the final render.
  const settled = caughtUp && !streaming;
  const wasActiveRef = useRef(streaming && !reduced);
  useEffect(() => {
    if (reduced) {
      wasActiveRef.current = false;
      setLingering(false);
      return;
    }
    if (!settled) {
      wasActiveRef.current = true;
      setLingering(false);
      return;
    }
    if (!wasActiveRef.current) return;
    wasActiveRef.current = false;
    setLingering(true);
    const id = window.setTimeout(() => setLingering(false), SMOOTH_REVEAL_LINGER_MS);
    return () => window.clearTimeout(id);
  }, [settled, reduced]);

  if (reduced) return { shown: text, revealing: streaming };
  return {
    shown: caughtUp ? text : text.slice(0, effectiveLen),
    revealing: streaming || !caughtUp || lingering,
  };
}
