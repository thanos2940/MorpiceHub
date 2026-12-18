import { useEffect, useRef, useState } from "react";

/** Words per second the reveal never drops below while text is waiting. */
export const SMOOTH_REVEAL_BASE_WPS = 26;
/** The reveal speeds up so the backlog is never more than about this far behind. */
export const SMOOTH_REVEAL_CATCHUP_S = 0.9;
/** How long word animations keep running after the last word is shown. */
export const SMOOTH_REVEAL_LINGER_MS = 650;
/** Minimum interval between React state commits (~15.6Hz, aligned with SSE flush cadence). */
export const SMOOTH_REVEAL_COMMIT_INTERVAL_MS = 64;

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return /\s/.test(text[index]);
}

function countWordTransitions(
  text: string,
  start: number,
  end: number,
  prevInWord: boolean,
): { words: number; inWord: boolean } {
  let words = 0;
  let inWord = prevInWord;
  for (let i = start; i < end; i += 1) {
    const ws = isWhitespaceAt(text, i);
    if (!ws && !inWord) {
      words += 1;
    }
    inWord = !ws;
  }
  return { words, inWord };
}

export interface WordBacklogTracker {
  syncText(text: string, shownLen: number): void;
  advance(text: string, from: number, next: number): void;
  getBacklog(text: string, from: number): number;
}

/**
 * Tracks unshown word backlog incrementally as `text` appends and `shownLen`
 * advances, avoiding full-tail regex splits on every reveal frame while
 * staying exact with `countWords(text, from)` (including mid-word splits).
 */
export function createWordBacklogTracker(): WordBacklogTracker {
  let trackedText = "";
  let totalWords = 0;
  let endInWord = false;
  let shownWords = 0;
  let trackedShownLen = 0;

  function resetAll(text: string, shownLen: number) {
    const clampedShown = Math.min(shownLen, text.length);
    const totalRes = countWordTransitions(text, 0, text.length, false);
    const shownRes =
      clampedShown === text.length
        ? totalRes
        : countWordTransitions(text, 0, clampedShown, false);
    trackedText = text;
    totalWords = totalRes.words;
    endInWord = totalRes.inWord;
    shownWords = shownRes.words;
    trackedShownLen = clampedShown;
  }

  return {
    syncText(text: string, shownLen: number) {
      const clampedShown = Math.min(shownLen, text.length);
      if (text === trackedText) {
        if (clampedShown !== trackedShownLen) {
          if (clampedShown > trackedShownLen) {
            const prevInWord = trackedShownLen > 0 && !isWhitespaceAt(text, trackedShownLen - 1);
            const delta = countWordTransitions(text, trackedShownLen, clampedShown, prevInWord);
            shownWords += delta.words;
          } else {
            shownWords = countWordTransitions(text, 0, clampedShown, false).words;
          }
          trackedShownLen = clampedShown;
        }
        return;
      }

      if (text.length >= trackedText.length && text.startsWith(trackedText)) {
        const delta = countWordTransitions(text, trackedText.length, text.length, endInWord);
        totalWords += delta.words;
        endInWord = delta.inWord;
        trackedText = text;
        if (clampedShown !== trackedShownLen) {
          if (clampedShown > trackedShownLen) {
            const prevInWord = trackedShownLen > 0 && !isWhitespaceAt(text, trackedShownLen - 1);
            shownWords += countWordTransitions(text, trackedShownLen, clampedShown, prevInWord).words;
          } else {
            shownWords = countWordTransitions(text, 0, clampedShown, false).words;
          }
          trackedShownLen = clampedShown;
        }
        return;
      }

      resetAll(text, clampedShown);
    },

    advance(text: string, from: number, next: number) {
      if (text !== trackedText) {
        resetAll(text, next);
        return;
      }
      if (from === trackedShownLen && next >= from) {
        const prevInWord = from > 0 && !isWhitespaceAt(text, from - 1);
        shownWords += countWordTransitions(text, from, next, prevInWord).words;
        trackedShownLen = next;
      } else {
        shownWords = countWordTransitions(text, 0, next, false).words;
        trackedShownLen = next;
      }
    },

    getBacklog(text: string, from: number): number {
      if (text !== trackedText || from !== trackedShownLen) {
        this.syncText(text, from);
      }
      if (from >= text.length) return 0;
      const straddling =
        from > 0 && !isWhitespaceAt(text, from - 1) && !isWhitespaceAt(text, from);
      return totalWords - shownWords + (straddling ? 1 : 0);
    },
  };
}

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
    while (i < n && isWhitespaceAt(text, i)) i += 1;
    while (i < n && !isWhitespaceAt(text, i)) i += 1;
    while (i < n && isWhitespaceAt(text, i)) i += 1;
    remaining -= 1;
  }
  return i;
}

/** Number of whitespace-separated words in `text` from `from` to the end. */
export function countWords(text: string, from: number): number {
  const rest = text.slice(from).trim();
  return rest ? rest.split(/\s+/).length : 0;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Smooths a streamed answer so it flows in at a steady, readable pace instead
 * of jumping forward in network-sized bursts.
 *
 * While `streaming` (or while text is still waiting to be shown) words are
 * released on throttled animation frames (~15.6Hz) at `SMOOTH_REVEAL_BASE_WPS`,
 * speeding up when a backlog builds so the reveal is never more than about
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
  const reduced = useRef(prefersReducedMotion()).current;
  const [shownLen, setShownLen] = useState(() => (streaming && !reduced ? 0 : text.length));
  const [lingering, setLingering] = useState(false);
  const textRef = useRef(text);
  textRef.current = text;
  const shownRef = useRef(shownLen);
  shownRef.current = shownLen;
  const trackerRef = useRef<WordBacklogTracker | null>(null);
  if (trackerRef.current === null) {
    trackerRef.current = createWordBacklogTracker();
  }
  const lastCommitRef = useRef(0);

  // If the text was replaced rather than extended (retry, edit), never show a
  // stale prefix longer than the new text.
  const effectiveLen = Math.min(shownLen, text.length);
  const caughtUp = reduced || effectiveLen >= text.length;

  // Keep the incremental word tracker synced as text appends.
  if (!reduced) {
    trackerRef.current.syncText(text, effectiveLen);
    if (effectiveLen === 0) {
      lastCommitRef.current = 0;
    }
  }

  useEffect(() => {
    if (caughtUp) return;
    let raf = 0;
    let budget = 0;
    const tracker = trackerRef.current!;
    const tick = (now: number) => {
      const target = textRef.current;
      const from = Math.min(shownRef.current, target.length);
      if (from >= target.length) return;

      const lastCommit = lastCommitRef.current;
      if (lastCommit !== 0 && now - lastCommit < SMOOTH_REVEAL_COMMIT_INTERVAL_MS) {
        raf = requestAnimationFrame(tick);
        return;
      }

      const elapsedMs = lastCommit ? now - lastCommit : SMOOTH_REVEAL_COMMIT_INTERVAL_MS;
      const dt =
        elapsedMs > 250
          ? SMOOTH_REVEAL_COMMIT_INTERVAL_MS / 1000
          : Math.min(0.15, elapsedMs / 1000);
      lastCommitRef.current = now;

      const backlog = tracker.getBacklog(target, from);
      const wps = Math.max(SMOOTH_REVEAL_BASE_WPS, backlog / SMOOTH_REVEAL_CATCHUP_S);
      budget += wps * dt;
      const whole = Math.floor(budget);
      if (whole > 0) {
        budget -= whole;
        const next = advanceWords(target, from, whole);
        tracker.advance(target, from, next);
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
    if (reduced) return;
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
