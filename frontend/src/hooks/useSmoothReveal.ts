import { useEffect, useRef, useState } from "react";

/** Words per second the reveal never drops below while text is waiting. */
export const SMOOTH_REVEAL_BASE_WPS = 26;
/** The reveal speeds up so the backlog is never more than about this far behind. */
export const SMOOTH_REVEAL_CATCHUP_S = 0.9;
/** How long word animations keep running after the last word is shown. */
export const SMOOTH_REVEAL_LINGER_MS = 650;

function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 128) return false;
  return /\s/.test(text[index]);
}

function countWordsRange(text: string, start: number, end: number): number {
  let words = 0;
  let inWord = false;
  for (let i = start; i < end; i += 1) {
    if (isWhitespace(text, i)) {
      inWord = false;
    } else if (!inWord) {
      words += 1;
      inWord = true;
    }
  }
  return words;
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
    while (i < n && isWhitespace(text, i)) i += 1;
    while (i < n && !isWhitespace(text, i)) i += 1;
    while (i < n && isWhitespace(text, i)) i += 1;
    remaining -= 1;
  }
  return i;
}

/** Number of whitespace-separated words in `text` from `from` to the end. */
export function countWords(text: string, from: number): number {
  const start = from < 0 ? Math.max(0, text.length + from) : Math.min(from, text.length);
  return countWordsRange(text, start, text.length);
}

export interface IncrementalWordCounterState {
  text: string;
  totalWords: number;
  shownLen: number;
  shownWords: number;
}

export function createWordCounter(text: string, shownLen = 0): IncrementalWordCounterState {
  const clamped = Math.max(0, Math.min(shownLen, text.length));
  const totalWords = countWordsRange(text, 0, text.length);
  const shownWords =
    clamped === 0 ? 0 : clamped === text.length ? totalWords : countWordsRange(text, 0, clamped);
  return {
    text,
    totalWords,
    shownLen: clamped,
    shownWords,
  };
}

/**
 * Updates cached word totals when `nextText` arrives.
 * - Identical string: O(1) no-op.
 * - Append-only growth: scans only the newly appended suffix.
 * - Replacement (retry/edit): resets watermarks and recounts safely.
 */
export function syncWordCounter(
  state: IncrementalWordCounterState,
  nextText: string,
  shownLen?: number,
): IncrementalWordCounterState {
  if (nextText !== state.text) {
    if (nextText.length >= state.text.length && nextText.startsWith(state.text)) {
      let inWord = state.text.length > 0 && !isWhitespace(state.text, state.text.length - 1);
      let added = 0;
      for (let i = state.text.length; i < nextText.length; i += 1) {
        if (isWhitespace(nextText, i)) {
          inWord = false;
        } else if (!inWord) {
          added += 1;
          inWord = true;
        }
      }
      state.text = nextText;
      state.totalWords += added;
    } else {
      const clamped = Math.max(0, Math.min(shownLen ?? state.shownLen, nextText.length));
      state.text = nextText;
      state.totalWords = countWordsRange(nextText, 0, nextText.length);
      state.shownLen = clamped;
      state.shownWords =
        clamped === 0
          ? 0
          : clamped === nextText.length
            ? state.totalWords
            : countWordsRange(nextText, 0, clamped);
      return state;
    }
  }

  if (shownLen !== undefined) {
    const clamped = Math.max(0, Math.min(shownLen, state.text.length));
    if (clamped !== state.shownLen) {
      state.shownLen = clamped;
      state.shownWords =
        clamped === 0
          ? 0
          : clamped === state.text.length
            ? state.totalWords
            : countWordsRange(state.text, 0, clamped);
    }
  }

  return state;
}

/** O(1) exact remaining word count from `state.shownLen` to `state.text.length`. */
export function remainingWordCount(state: IncrementalWordCounterState): number {
  const { text, totalWords, shownLen, shownWords } = state;
  if (shownLen >= text.length) return 0;
  if (shownLen === 0) return totalWords;
  const straddling = !isWhitespace(text, shownLen - 1) && !isWhitespace(text, shownLen);
  return totalWords - shownWords + (straddling ? 1 : 0);
}

/**
 * Advances `state.shownLen` by `count` words (matching `advanceWords`) while
 * updating `state.shownWords` incrementally in O(count).
 */
export function advanceWordCounter(
  state: IncrementalWordCounterState,
  count: number,
): number {
  const text = state.text;
  const n = text.length;
  let i = Math.min(state.shownLen, n);
  let remaining = count;
  let inWord = i > 0 && !isWhitespace(text, i - 1);
  let addedShownWords = 0;

  while (remaining > 0 && i < n) {
    while (i < n && isWhitespace(text, i)) {
      inWord = false;
      i += 1;
    }
    if (i < n && !isWhitespace(text, i)) {
      if (!inWord) {
        addedShownWords += 1;
        inWord = true;
      }
      while (i < n && !isWhitespace(text, i)) i += 1;
    }
    while (i < n && isWhitespace(text, i)) {
      inWord = false;
      i += 1;
    }
    remaining -= 1;
  }

  state.shownLen = i;
  state.shownWords += addedShownWords;
  return i;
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
  textRef.current = text;
  const shownRef = useRef(shownLen);
  const counterRef = useRef<IncrementalWordCounterState | null>(null);
  const wasActiveRef = useRef(streaming && !reduced && !stopped);

  // Reset reveal progress whenever an in-place retry increments resetKey or
  // text shrinks below the previously revealed offset.
  const resetKeyChanged = resetKey !== prevResetKey;
  const textShrank = text.length < shownLen;
  let currentShownLen = shownLen;
  let currentLingering = lingering;

  if (resetKeyChanged || textShrank) {
    currentShownLen = streaming && !reduced && !stopped ? 0 : text.length;
    currentLingering = false;
    wasActiveRef.current = streaming && !reduced && !stopped;
    if (resetKeyChanged) setPrevResetKey(resetKey);
    if (shownLen !== currentShownLen) setShownLen(currentShownLen);
    if (lingering) setLingering(false);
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
      if (from >= target.length) return;
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
      last = now;
      if (!counterRef.current) {
        counterRef.current = createWordCounter(target, from);
      } else {
        syncWordCounter(counterRef.current, target, from);
      }
      const backlog = remainingWordCount(counterRef.current);
      const wps = Math.max(SMOOTH_REVEAL_BASE_WPS, backlog / SMOOTH_REVEAL_CATCHUP_S);
      budget += wps * dt;
      const whole = Math.floor(budget);
      if (whole > 0) {
        budget -= whole;
        const next = advanceWordCounter(counterRef.current, whole);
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
