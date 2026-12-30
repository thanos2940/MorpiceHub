import { useEffect, useRef, useState } from "react";

import { prefersReducedMotion } from "../utils/scroll";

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
export interface UseSmoothRevealOptions {
  /** Explicitly stopped by the user; halts reveal and linger immediately. */
  stopped?: boolean;
  /** Incremented when the message is replaced/retried in place. */
  resetKey?: number | string;
}

export function useSmoothReveal(
  text: string,
  streaming: boolean,
  options?: UseSmoothRevealOptions,
): { shown: string; revealing: boolean } {
  const stopped = Boolean(options?.stopped);
  const resetKey = options?.resetKey;

  const reduced = useRef(prefersReducedMotion()).current;
  const [shownLen, setShownLen] = useState(() =>
    streaming && !reduced && !stopped ? 0 : text.length,
  );
  const [lingering, setLingering] = useState(false);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const textRef = useRef(text);
  const prevText = textRef.current;
  textRef.current = text;
  const shownRef = useRef(shownLen);
  const wasActiveRef = useRef(streaming && !reduced && !stopped);

  // Reset reveal progress whenever an in-place retry increments resetKey or
  // text is replaced with shorter unrelated content. When a trailing suffix is
  // stripped during streaming (e.g. an "[Options: ...]" block trimmed off the
  // end), clamp to the shorter prefix instead of wiping the visible reply.
  const resetKeyChanged = resetKey !== prevResetKey;
  const textShrank = text.length < shownLen;
  const isSuffixStrip =
    textShrank && text.length > 0 && prevText.startsWith(text);
  let currentShownLen = shownLen;
  let currentLingering = lingering;

  if (resetKeyChanged || (textShrank && !isSuffixStrip)) {
    currentShownLen = streaming && !reduced && !stopped ? 0 : text.length;
    currentLingering = false;
    wasActiveRef.current = streaming && !reduced && !stopped;
    if (resetKeyChanged) setPrevResetKey(resetKey);
    if (shownLen !== currentShownLen) setShownLen(currentShownLen);
    if (lingering) setLingering(false);
  } else if (isSuffixStrip) {
    currentShownLen = text.length;
    if (shownLen !== currentShownLen) setShownLen(currentShownLen);
  } else if (stopped) {
    currentShownLen = text.length;
    currentLingering = false;
    wasActiveRef.current = false;
    if (shownLen !== text.length) setShownLen(text.length);
    if (lingering) setLingering(false);
  }

  shownRef.current = currentShownLen;

  const effectiveLen = Math.min(currentShownLen, text.length);
  const caughtUp = reduced || stopped || effectiveLen >= text.length;

  useEffect(() => {
    if (caughtUp) return;
    let raf = 0;
    let last = 0;
    let budget = 0;
    const tick = (now: number) => {
      const target = textRef.current;
      const from = Math.min(shownRef.current, target.length);
      // Never end the loop from in here. When the last waiting word and new
      // network text land in the same frame, React renders both at once and
      // `caughtUp` stays false, so this effect would not start again and the
      // rest of the answer would stay hidden. The cleanup stops the loop.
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
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [caughtUp]);

  // Keep animating for a beat after the reply settles so the last words
  // finish fading instead of snapping to the final render. An explicit stop
  // bypasses linger and clears any pending timer immediately.
  const settled = caughtUp && !streaming;
  useEffect(() => {
    if (reduced || stopped) {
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
  }, [settled, reduced, stopped]);

  if (stopped) return { shown: text, revealing: false };
  if (reduced) return { shown: text, revealing: streaming };
  return {
    shown: caughtUp ? text : text.slice(0, effectiveLen),
    revealing: streaming || !caughtUp || currentLingering,
  };
}
