/**
 * Shared CommonMark line-level patterns and helpers used by the Markdown
 * lexer, streaming block splitter, and streaming inline balancer.
 */

export const BLANK_LINE_RE = /^[ \t]*$/;
export const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
export const QUOTE_PREFIX_RE = /^ {0,3}>[ \t]?/;
export const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
export const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const FENCE_CLOSE_RELAXED_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

export interface FenceMarker {
  char: "`" | "~";
  length: number;
}

export interface FenceOpenMatch extends FenceMarker {
  indent: number;
  info: string;
}

export function stripQuotePrefix(line: string): { depth: number; rest: string } {
  let depth = 0;
  let rest = line;
  while (true) {
    const match = rest.match(QUOTE_PREFIX_RE);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

export function matchFenceOpen(line: string): FenceOpenMatch | null {
  const match = line.match(FENCE_OPEN_RE);
  if (!match) return null;
  const marker = match[2];
  const info = match[3];
  const char = marker[0] as "`" | "~";
  // CommonMark: info strings for backtick code blocks cannot contain backticks.
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: marker.length, indent: match[1].length, info };
}

export function matchesFenceClose(
  line: string,
  fence: FenceMarker,
  relaxedIndent = false,
): boolean {
  const match = line.match(relaxedIndent ? FENCE_CLOSE_RELAXED_RE : FENCE_CLOSE_RE);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}
