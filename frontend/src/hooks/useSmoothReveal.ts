import { useEffect, useRef, useState } from "react";

/** Words per second the reveal never drops below while text is waiting. */
export const SMOOTH_REVEAL_BASE_WPS = 26;
/** The reveal speeds up so the backlog is never more than about this far behind. */
export const SMOOTH_REVEAL_CATCHUP_S = 0.9;
/** How long word animations keep running after the last word is shown. */
export const SMOOTH_REVEAL_LINGER_MS = 650;
/** Maximum characters to hold back waiting for an inline Markdown token to close. */
export const INLINE_TOKEN_HOLD_CAP = 120;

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

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/**
 * Scans `fullLine.slice(0, limit)` and returns the index of the earliest
 * unclosed inline Markdown delimiter (`**`, `__`, `` ` ``, `~~`, or
 * `[...](...)`), or `-1` when all inline delimiters up to `limit` are closed.
 */
function findFirstUnclosedDelimiter(fullLine: string, limit: number): number {
  const openPairs: { token: "**" | "__" | "~~"; pos: number }[] = [];
  let earliest = -1;
  const recordUnclosed = (pos: number) => {
    if (earliest === -1 || pos < earliest) earliest = pos;
  };

  let i = 0;
  while (i < limit) {
    const ch = fullLine[i];

    // Escaped character: skip delimiter meaning.
    if (ch === "\\" && i + 1 < limit) {
      i += 2;
      continue;
    }

    // Inline code span (`...`, ``...``). Ignore fenced code blocks (``` at line start).
    if (ch === "`") {
      let run = 1;
      while (i + run < limit && fullLine[i + run] === "`") run += 1;
      const isFence = run >= 3 && /^[ \t]*$/.test(fullLine.slice(0, i));
      if (isFence) {
        i += run;
        continue;
      }
      // Look for a matching closing run of exactly `run` backticks within `limit`.
      let j = i + run;
      let closedAt = -1;
      while (j < limit) {
        if (fullLine[j] === "`") {
          let closeRun = 1;
          while (j + closeRun < limit && fullLine[j + closeRun] === "`") closeRun += 1;
          if (closeRun === run) {
            closedAt = j + closeRun;
            break;
          }
          j += closeRun;
        } else {
          j += 1;
        }
      }
      if (closedAt !== -1) {
        i = closedAt;
        continue;
      }
      recordUnclosed(i);
      break;
    }

    // Inline link or image: [label](url) / ![alt](url).
    if (ch === "[" || (ch === "!" && i + 1 < limit && fullLine[i + 1] === "[")) {
      const tokenStart = i;
      let j = ch === "!" ? i + 2 : i + 1;
      let bracketDepth = 1;
      let closeBracket = -1;
      while (j < limit) {
        if (fullLine[j] === "\\" && j + 1 < limit) {
          j += 2;
          continue;
        }
        if (fullLine[j] === "`") {
          let run = 1;
          while (j + run < limit && fullLine[j + run] === "`") run += 1;
          let k = j + run;
          let codeEnd = -1;
          while (k < limit) {
            if (fullLine[k] === "`") {
              let closeRun = 1;
              while (k + closeRun < limit && fullLine[k + closeRun] === "`") closeRun += 1;
              if (closeRun === run) {
                codeEnd = k + closeRun;
                break;
              }
              k += closeRun;
            } else {
              k += 1;
            }
          }
          if (codeEnd === -1) break;
          j = codeEnd;
          continue;
        }
        if (fullLine[j] === "[") {
          bracketDepth += 1;
        } else if (fullLine[j] === "]") {
          bracketDepth -= 1;
          if (bracketDepth === 0) {
            closeBracket = j;
            break;
          }
        }
        j += 1;
      }

      if (closeBracket === -1) {
        recordUnclosed(tokenStart);
        break;
      }

      const nextIdx = closeBracket + 1;
      if (nextIdx < limit && fullLine[nextIdx] === "(") {
        // Scan for matching closing parenthesis, allowing nested parens in URLs.
        let p = nextIdx + 1;
        let parenDepth = 1;
        let closeParen = -1;
        while (p < limit) {
          if (fullLine[p] === "\\" && p + 1 < limit) {
            p += 2;
            continue;
          }
          if (fullLine[p] === "(") {
            parenDepth += 1;
          } else if (fullLine[p] === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) {
              closeParen = p;
              break;
            }
          }
          p += 1;
        }
        if (closeParen !== -1) {
          i = closeParen + 1;
          continue;
        }
        recordUnclosed(tokenStart);
        break;
      }

      // If `]` sits at the end of the slice and either `(` follows in `fullLine`
      // or nothing follows yet (still streaming), hold before `[` in case `(...)` arrives.
      if (nextIdx === limit && (fullLine[nextIdx] === "(" || nextIdx === fullLine.length)) {
        recordUnclosed(tokenStart);
        break;
      }

      // Plain `[text]` not followed by `(` — advance past the opener only.
      i = ch === "!" ? i + 2 : i + 1;
      continue;
    }

    // Paired two-character delimiters: **, __, ~~.
    if (i + 1 < limit && (ch === "*" || ch === "_" || ch === "~") && fullLine[i + 1] === ch) {
      // Ignore intraword `__` (e.g. `snake__case`).
      if (ch === "_" && isWordChar(fullLine[i - 1]) && isWordChar(fullLine[i + 2])) {
        i += 2;
        continue;
      }
      const token = (ch + ch) as "**" | "__" | "~~";
      let matchIdx = -1;
      for (let k = openPairs.length - 1; k >= 0; k -= 1) {
        if (openPairs[k].token === token) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx !== -1) {
        openPairs.splice(matchIdx, 1);
      } else {
        openPairs.push({ token, pos: i });
      }
      i += 2;
      continue;
    }

    i += 1;
  }

  for (const pair of openPairs) {
    recordUnclosed(pair.pos);
  }
  return earliest;
}

/**
 * Clamps a word-reveal candidate index so incomplete inline Markdown tokens
 * (`**`, `__`, `` ` ``, `~~`, `[...](...)`) are held until their closing
 * delimiter arrives while `streaming` is true. Releases once the token closes,
 * once the held span exceeds `maxHoldChars`, or when streaming ends.
 */
export function clampUnclosedInlineMarkdown(
  text: string,
  from: number,
  candidate: number,
  streaming: boolean,
  maxHoldChars = INLINE_TOKEN_HOLD_CAP,
): number {
  if (!streaming || candidate <= from) return candidate;

  const lineStart = text.lastIndexOf("\n", candidate - 1) + 1;
  const lineEndIdx = text.indexOf("\n", candidate);
  const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;
  const fullLine = text.slice(lineStart, lineEnd);
  const localCandidate = candidate - lineStart;

  const unclosedLocal = findFirstUnclosedDelimiter(fullLine, localCandidate);
  if (unclosedLocal === -1) return candidate;

  const holdPos = lineStart + unclosedLocal;

  // Check whether the unclosed token already closes later on this line within the cap.
  let closedAt = -1;
  let probe = candidate;
  while (probe < lineEnd && probe - holdPos <= maxHoldChars) {
    const nextProbe = Math.min(lineEnd, advanceWords(text, probe, 1));
    if (nextProbe <= probe) break;
    probe = nextProbe;
    if (probe - holdPos > maxHoldChars) break;
    if (findFirstUnclosedDelimiter(fullLine, probe - lineStart) === -1) {
      closedAt = probe;
      break;
    }
  }
  if (
    closedAt === -1 &&
    lineEnd > candidate &&
    lineEnd - holdPos <= maxHoldChars &&
    findFirstUnclosedDelimiter(fullLine, lineEnd - lineStart) === -1
  ) {
    closedAt = lineEnd;
  }

  if (closedAt !== -1) {
    // If there is clean text before the opening delimiter, reveal up to it first;
    // once we are at the opener, release the complete closed token atomically.
    if (holdPos > from) return holdPos;
    let end = closedAt;
    while (end < text.length && /\s/.test(text[end])) end += 1;
    return end;
  }

  // Token has not closed yet: fall back to normal word reveal if it exceeds the cap.
  if (text.length - holdPos > maxHoldChars) return candidate;

  // Hold right before the unclosed delimiter (or stay at `from` if already there).
  return holdPos > from ? holdPos : from;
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
  /** Alias for `stopped`: immediately reveal all current text and skip trailing linger. */
  snap?: boolean;
  /** Incremented when the message is replaced/retried in place. */
  resetKey?: number | string;
}

export function useSmoothReveal(
  text: string,
  streaming: boolean,
  options?: UseSmoothRevealOptions,
): { shown: string; revealing: boolean } {
  const stopped = Boolean(options?.stopped || options?.snap);
  const resetKey = options?.resetKey;

  const reduced = useRef(prefersReducedMotion()).current;
  const [shownLen, setShownLen] = useState(() =>
    streaming && !reduced && !stopped ? 0 : text.length,
  );
  const [lingering, setLingering] = useState(false);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const prevTextRef = useRef(text);
  const textRef = useRef(text);
  textRef.current = text;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const shownRef = useRef(shownLen);
  const heldRef = useRef(false);
  const startLoopRef = useRef<(() => void) | null>(null);
  const wasActiveRef = useRef(streaming && !reduced && !stopped);

  // Reset reveal progress whenever an in-place retry increments resetKey,
  // text shrinks below the previously revealed offset, or the streaming prefix changes.
  const prevText = prevTextRef.current;
  prevTextRef.current = text;
  const resetKeyChanged = resetKey !== prevResetKey;
  const textShrank = text.length < shownLen;
  const prefixChanged =
    streaming &&
    !stopped &&
    prevText.length > 0 &&
    text.length > 0 &&
    !text.startsWith(prevText) &&
    !prevText.startsWith(text);
  let currentShownLen = shownLen;
  let currentLingering = lingering;

  if (resetKeyChanged || textShrank || prefixChanged) {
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
      raf = 0;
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
        const candidate = advanceWords(target, from, whole);
        const next = clampUnclosedInlineMarkdown(target, from, candidate, streamingRef.current);
        if (next <= from) {
          // Pause rAF while waiting for an unclosed inline token to close;
          // the effect below resumes as soon as `text` or `streaming` changes.
          heldRef.current = true;
          return;
        }
        budget -= whole;
        shownRef.current = next;
        setShownLen(next);
        if (next >= target.length) return;
      }
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (raf === 0) {
        last = 0;
        raf = requestAnimationFrame(tick);
      }
    };
    startLoopRef.current = start;
    heldRef.current = false;
    start();
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = 0;
      startLoopRef.current = null;
      heldRef.current = false;
    };
  }, [caughtUp]);

  useEffect(() => {
    if (heldRef.current && startLoopRef.current) {
      heldRef.current = false;
      startLoopRef.current();
    }
  }, [text, streaming]);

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
