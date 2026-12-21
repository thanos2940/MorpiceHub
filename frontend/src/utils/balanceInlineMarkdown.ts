/**
 * Balances unclosed inline Markdown constructs in an actively streaming tail
 * slice so the Markdown lexer creates the final inline elements on the first revealed
 * word instead of flashing raw delimiters and remounting `.chat-word` spans.
 *
 * Runs in a single O(n) pass over the slice and is only intended for the
 * mutable tail block while `streaming` is true. Completed messages always pass
 * raw text directly to the Markdown lexer.
 */

interface DelimEntry {
  char: "*" | "_" | "~";
  len: 1 | 2;
  start: number;
  end: number;
}

interface LinkState {
  start: number;
  phase: "label" | "after_label" | "dest" | "ref";
  bracketDepth: number;
  parenDepth: number;
}

interface CodeSpanState {
  count: number;
  start: number;
  end: number;
}

interface FenceState {
  char: "`" | "~";
  length: number;
}

const MAX_HELD_LABEL_LEN = 120;

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function stripQuotePrefix(line: string): string {
  let rest = line;
  while (true) {
    const match = rest.match(/^ {0,3}>[ \t]?/);
    if (!match) break;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

function matchOpeningFence(line: string): FenceState | null {
  const rest = stripQuotePrefix(line);
  const match = rest.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function matchesClosingFence(line: string, fence: FenceState): boolean {
  const rest = stripQuotePrefix(line);
  const match = rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

function hasNonWhitespace(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    if (!/\s/.test(text[i])) return true;
  }
  return false;
}

function insertBeforeTrailingWhitespace(text: string, insertion: string): string {
  let split = text.length;
  while (split > 0 && /\s/.test(text[split - 1])) {
    split -= 1;
  }
  if (split === text.length) {
    return text + insertion;
  }
  return text.slice(0, split) + insertion + text.slice(split);
}

export function balanceStreamingInlineMarkdown(source: string): string {
  if (!source) return source;

  const n = source.length;
  let fence: FenceState | null = null;
  let codeSpan: CodeSpanState | null = null;
  let link: LinkState | null = null;
  const delims: DelimEntry[] = [];

  let i = 0;
  let atLineStart = true;

  while (i < n) {
    if (atLineStart) {
      atLineStart = false;
      const lineEnd = source.indexOf("\n", i);
      const endOfLine = lineEnd === -1 ? n : lineEnd;
      const line = source.slice(i, endOfLine);

      if (fence) {
        if (matchesClosingFence(line, fence)) {
          fence = null;
        }
        i = lineEnd === -1 ? n : lineEnd + 1;
        atLineStart = true;
        continue;
      }

      if (!codeSpan) {
        // Blank line resets CommonMark inline constructs.
        if (/^[ \t]*$/.test(line)) {
          delims.length = 0;
          link = null;
          i = lineEnd === -1 ? n : lineEnd + 1;
          atLineStart = true;
          continue;
        }

        const openedFence = matchOpeningFence(line);
        if (openedFence) {
          fence = openedFence;
          delims.length = 0;
          link = null;
          i = lineEnd === -1 ? n : lineEnd + 1;
          atLineStart = true;
          continue;
        }
      }
    }

    const ch = source[i];

    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }

    // Inside an inline code span: backslashes do not escape, only an exact
    // matching backtick run closes it.
    if (codeSpan) {
      if (ch === "`") {
        let j = i;
        while (j < n && source[j] === "`") j += 1;
        if (j - i === codeSpan.count) {
          codeSpan = null;
        }
        i = j;
        continue;
      }
      i += 1;
      continue;
    }

    // Transition immediately after `]` of a link/image label.
    if (link && link.phase === "after_label") {
      if (ch === "(") {
        link.phase = "dest";
        link.parenDepth = 1;
        i += 1;
        continue;
      }
      if (ch === "[") {
        link.phase = "ref";
        i += 1;
        continue;
      }
      // Not followed by `(` or `[` — it was plain bracketed text, not a link.
      link = null;
      // Fall through to process `ch` normally.
    }

    // Inside link destination `(...)`: ignore emphasis delimiters (URLs often
    // contain `_` or `~`) and track balanced parentheses.
    if (link && link.phase === "dest") {
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        link.parenDepth += 1;
      } else if (ch === ")") {
        link.parenDepth -= 1;
        if (link.parenDepth === 0) {
          link = null;
        }
      }
      i += 1;
      continue;
    }

    // Inside reference link `[label][ref]`.
    if (link && link.phase === "ref") {
      if (ch === "\\" && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === "]") {
        link = null;
      }
      i += 1;
      continue;
    }

    // Backslash escape outside code spans and fences.
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }

    // Inline code span opener.
    if (ch === "`") {
      let j = i;
      while (j < n && source[j] === "`") j += 1;
      codeSpan = { count: j - i, start: i, end: j };
      i = j;
      continue;
    }

    // Link or image brackets.
    if (ch === "[") {
      if (link && link.phase === "label") {
        link.bracketDepth += 1;
      } else {
        const start = i > 0 && source[i - 1] === "!" && !(i > 1 && source[i - 2] === "\\") ? i - 1 : i;
        link = { start, phase: "label", bracketDepth: 1, parenDepth: 0 };
      }
      i += 1;
      continue;
    }

    if (ch === "]" && link && link.phase === "label") {
      link.bracketDepth -= 1;
      if (link.bracketDepth === 0) {
        link.phase = "after_label";
      }
      i += 1;
      continue;
    }

    // Emphasis (`*`, `**`, `_`, `__`) and GFM strikethrough (`~~`).
    if (ch === "*" || ch === "_" || ch === "~") {
      let j = i;
      while (j < n && source[j] === ch) j += 1;
      const runLen = j - i;

      if (ch === "~" && runLen !== 2) {
        i = j;
        continue;
      }

      const prevCh = i > 0 ? source[i - 1] : undefined;
      const nextCh = j < n ? source[j] : undefined;

      const canClose =
        !isWhitespace(prevCh) && (ch !== "_" || !isWordChar(nextCh));
      const canOpen =
        !isWhitespace(nextCh) && (ch !== "_" || !isWordChar(prevCh));

      let remaining = runLen;

      if (canClose && remaining > 0) {
        while (remaining > 0) {
          let matchIdx = -1;
          for (let k = delims.length - 1; k >= 0; k -= 1) {
            if (delims[k].char === ch) {
              matchIdx = k;
              break;
            }
          }
          if (matchIdx === -1) break;

          const opener = delims[matchIdx];
          if (ch === "~") {
            if (remaining >= 2 && opener.len === 2) {
              delims.length = matchIdx;
              remaining -= 2;
            } else {
              break;
            }
          } else if (remaining >= opener.len) {
            delims.length = matchIdx;
            remaining -= opener.len;
          } else {
            // `remaining === 1` closing half of a length-2 opener (`**` -> `*`).
            delims.length = matchIdx + 1;
            opener.len = 1;
            remaining = 0;
          }
        }
      }

      if (canOpen && remaining > 0) {
        let pos = j - remaining;
        if (ch === "~") {
          if (remaining === 2) {
            delims.push({ char: "~", len: 2, start: pos, end: pos + 2 });
          }
        } else {
          while (remaining > 0) {
            const take: 1 | 2 = remaining >= 2 ? 2 : 1;
            delims.push({ char: ch, len: take, start: pos, end: pos + take });
            pos += take;
            remaining -= take;
          }
        }
      }

      i = j;
      continue;
    }

    i += 1;
  }

  // Unclosed fenced code blocks already parse cleanly as <pre><code>.
  if (fence) return source;

  let result = source;

  // Hold back incomplete inline link/image syntax at the tail until closed.
  if (link) {
    const shouldHoldLink =
      link.phase === "dest" ||
      link.phase === "ref" ||
      link.phase === "after_label" ||
      (link.phase === "label" && result.length - link.start <= MAX_HELD_LABEL_LEN);

    if (shouldHoldLink) {
      result = result.slice(0, link.start);
      // Drop any code span or emphasis opened inside the held-back link tail.
      if (codeSpan && codeSpan.start >= link.start) {
        codeSpan = null;
      }
      while (delims.length > 0 && delims[delims.length - 1].start >= link.start) {
        delims.pop();
      }
    }
  }

  // Auto-close an unclosed inline code span (or strip if empty).
  if (codeSpan) {
    if (!hasNonWhitespace(result, codeSpan.end, result.length)) {
      result = result.slice(0, codeSpan.start);
    } else {
      const closing = "`".repeat(codeSpan.count);
      let split = result.length;
      while (split > 0 && /\s/.test(result[split - 1])) {
        split -= 1;
      }
      const needsPad = split > codeSpan.end && result[split - 1] === "`";
      const insertion = needsPad ? ` ${closing}` : closing;
      result =
        split === result.length
          ? result + insertion
          : result.slice(0, split) + insertion + result.slice(split);
    }
  }

  // Strip dangling empty emphasis openers at the very tail.
  while (delims.length > 0) {
    const top = delims[delims.length - 1];
    if (!hasNonWhitespace(result, top.end, result.length)) {
      result = result.slice(0, top.start);
      delims.pop();
    } else {
      break;
    }
  }

  // Auto-close remaining emphasis/strikethrough delimiters in LIFO order before
  // trailing whitespace so CommonMark right-flanking rules are satisfied.
  if (delims.length > 0) {
    let suffix = "";
    for (let k = delims.length - 1; k >= 0; k -= 1) {
      suffix += delims[k].char.repeat(delims[k].len);
    }
    result = insertBeforeTrailingWhitespace(result, suffix);
  }

  return result;
}
