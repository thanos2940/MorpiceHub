export interface StreamingMarkdownBlocks {
  completed: string[];
  tail: string;
}

export interface IncrementalMarkdownBlocksState extends StreamingMarkdownBlocks {
  source: string;
  hasCR: boolean;
  cursor: number;
  tailStart: number;
  blockKind: BlockKind;
  fence: FenceState | null;
  blankRunEndOffset: number;
  lastScannedLines: number;
}

const REF_LINK_DEF_RE = /^ {0,3}\[[^\]]+\]:/m;

/**
 * Returns true if `source` contains a Markdown link reference definition
 * (e.g. `[label]: https://...`), which may be referenced by earlier blocks.
 */
export function hasReferenceLinkDefinition(source: string): boolean {
  return source.includes("]:") && REF_LINK_DEF_RE.test(source);
}

export function createStreamingMarkdownBlocksState(): IncrementalMarkdownBlocksState {
  return {
    source: "",
    hasCR: false,
    completed: [],
    tail: "",
    cursor: 0,
    tailStart: 0,
    blockKind: "none",
    fence: null,
    blankRunEndOffset: -1,
    lastScannedLines: 0,
  };
}

type BlockKind = "none" | "ul" | "ol" | "indented" | "other";

interface FenceState {
  char: "`" | "~";
  length: number;
  quoteDepth: number;
}

const BLANK_LINE_RE = /^[ \t]*$/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const UL_MARKER_RE = /^ {0,3}[-+*](?:[ \t]+|$)/;
const OL_MARKER_RE = /^ {0,3}\d{1,9}[.)](?:[ \t]+|$)/;
const PARTIAL_LIST_PREFIX_RE = /^(?: {1,3}| {0,3}\d{1,9}| {0,3}[-+*])$/;
const INDENTED_LIST_CONT_RE = /^(?: {2,}|\t)/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;

function stripQuotePrefix(line: string): { depth: number; rest: string } {
  let depth = 0;
  let rest = line;
  while (true) {
    const match = rest.match(/^ {0,3}>[ \t]?/);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

function matchOpeningFence(line: string, inList: boolean): FenceState | null {
  const { depth, rest } = stripQuotePrefix(line);
  const candidate =
    depth === 0 && inList
      ? rest.replace(/^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?/, "")
      : rest;
  const maxIndentRe = depth === 0 && inList ? /^(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const match = candidate.match(maxIndentRe);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  const char = marker[0] as "`" | "~";
  // CommonMark: info strings for backtick code blocks cannot contain backticks.
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: marker.length, quoteDepth: depth };
}

function matchesClosingFence(line: string, fence: FenceState, inList: boolean): boolean {
  const { depth, rest } = stripQuotePrefix(line);
  if (depth !== fence.quoteDepth) return false;
  const closeRe =
    depth === 0 && inList ? /^[ \t]*(`{3,}|~{3,})[ \t]*$/ : /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  const match = rest.match(closeRe);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

function classifyBlockStart(line: string): BlockKind {
  if (THEMATIC_BREAK_RE.test(line)) return "other";
  if (UL_MARKER_RE.test(line)) return "ul";
  if (OL_MARKER_RE.test(line)) return "ol";
  if (INDENTED_CODE_RE.test(line)) return "indented";
  return "other";
}

function couldContinueBlock(kind: BlockKind, nextLine: string, isLastLine: boolean): boolean {
  if (kind === "ul" || kind === "ol") {
    if (THEMATIC_BREAK_RE.test(nextLine)) return false;
    if (INDENTED_LIST_CONT_RE.test(nextLine)) return true;
    if (kind === "ul" && UL_MARKER_RE.test(nextLine)) return true;
    if (kind === "ol" && OL_MARKER_RE.test(nextLine)) return true;
    // Hold if the very last streaming line could still turn into a list marker or indent.
    if (isLastLine && PARTIAL_LIST_PREFIX_RE.test(nextLine)) return true;
    return false;
  }
  if (kind === "indented") {
    if (INDENTED_CODE_RE.test(nextLine)) return true;
    if (isLastLine && /^ {1,3}$/.test(nextLine)) return true;
    return false;
  }
  return false;
}

/**
 * Incrementally advances block splitting for a streaming Markdown string.
 *
 * On append-only updates (without `\r`), resumes scanning at `state.cursor`
 * (right after the last complete `\n`-terminated line) without rescanning
 * earlier lines or copying `state.completed` unless a new block completes.
 * If `source` is replaced instead of extended, resets cleanly from offset 0.
 */
export function advanceStreamingMarkdownBlocks(
  state: IncrementalMarkdownBlocksState,
  source: string,
): IncrementalMarkdownBlocksState {
  if (!source) {
    return state.source === "" ? state : createStreamingMarkdownBlocksState();
  }
  if (source === state.source) {
    return state;
  }

  const isAppend = source.length >= state.source.length && source.startsWith(state.source);
  const suffixHasCR = isAppend
    ? source.indexOf("\r", state.source.length) !== -1
    : source.includes("\r");
  const hasCR = (isAppend && state.hasCR) || suffixHasCR;

  let scanText = source;
  let completed = state.completed;
  let copiedCompleted = false;
  let cursor = state.cursor;
  let tailStart = state.tailStart;
  let blockKind = state.blockKind;
  let fence = state.fence;
  let blankRunEndOffset = state.blankRunEndOffset;

  if (!isAppend || hasCR) {
    scanText = hasCR ? source.replace(/\r\n?/g, "\n") : source;
    completed = [];
    copiedCompleted = true;
    cursor = 0;
    tailStart = 0;
    blockKind = "none";
    fence = null;
    blankRunEndOffset = -1;
  }

  let effectiveTailStart = tailStart;
  let pos = cursor;
  let scannedLines = 0;
  const n = scanText.length;

  while (pos <= n) {
    const nl = scanText.indexOf("\n", pos);
    const hasNewline = nl !== -1;
    const lineStart = pos;
    const lineEnd = hasNewline ? nl : n;
    const line = scanText.slice(lineStart, lineEnd);
    scannedLines += 1;

    const isBlank = BLANK_LINE_RE.test(line);

    if (hasNewline) {
      let handledByFence = false;
      if (fence) {
        // A blank line or line with shallower quote depth closes a blockquote-nested fence.
        if (fence.quoteDepth > 0 && stripQuotePrefix(line).depth < fence.quoteDepth) {
          fence = null;
        } else if (matchesClosingFence(line, fence, blockKind === "ul" || blockKind === "ol")) {
          fence = null;
          handledByFence = true;
        } else {
          handledByFence = true;
        }
      }

      if (!handledByFence) {
        if (isBlank) {
          if (blockKind !== "none" && blankRunEndOffset === -1) {
            blankRunEndOffset = lineStart - 1;
          }
        } else {
          if (blankRunEndOffset !== -1) {
            if (!couldContinueBlock(blockKind, line, false)) {
              const blockText = scanText.slice(tailStart, blankRunEndOffset);
              if (blockText.trim().length > 0) {
                if (!copiedCompleted) {
                  completed = completed.slice();
                  copiedCompleted = true;
                }
                completed.push(blockText);
              }
              tailStart = lineStart;
              blockKind = classifyBlockStart(line);
            }
            blankRunEndOffset = -1;
          } else if (blockKind === "none") {
            tailStart = lineStart;
            blockKind = classifyBlockStart(line);
          }

          const opened = matchOpeningFence(line, blockKind === "ul" || blockKind === "ol");
          if (opened) {
            fence = opened;
          }
        }
      }

      cursor = lineEnd + 1;
      effectiveTailStart = tailStart;
      pos = cursor;
      continue;
    }

    // Final incomplete line (no trailing newline yet): do not advance `cursor`
    // past `lineStart` unless this line permanently finalizes the previous block.
    if (!fence && !isBlank) {
      if (blankRunEndOffset !== -1) {
        if (!couldContinueBlock(blockKind, line, true)) {
          const blockText = scanText.slice(tailStart, blankRunEndOffset);
          if (blockText.trim().length > 0) {
            if (!copiedCompleted) {
              completed = completed.slice();
              copiedCompleted = true;
            }
            completed.push(blockText);
          }
          // Previous block is permanently finalized; reset checkpoint at `lineStart`
          // so the incomplete line is re-classified cleanly as more chars arrive.
          cursor = lineStart;
          tailStart = lineStart;
          effectiveTailStart = lineStart;
          blockKind = "none";
          fence = null;
          blankRunEndOffset = -1;
        }
      } else if (blockKind === "none") {
        effectiveTailStart = lineStart;
      }
    }
    break;
  }

  const tail = scanText.slice(effectiveTailStart);
  return {
    source,
    hasCR,
    completed,
    tail,
    cursor,
    tailStart,
    blockKind,
    fence,
    blankRunEndOffset,
    lastScannedLines: scannedLines,
  };
}

/**
 * Splits a streaming Markdown string into immutable completed top-level blocks
 * and one mutable tail block.
 *
 * Blocks are only finalized when separated by at least one blank line followed
 * by a non-blank line that cannot continue the preceding construct (fenced code
 * block, loose/nested list, or indented code block). Multi-line constructs such
 * as fenced code blocks, lists, blockquotes, and GFM tables remain intact in
 * the active tail block until closed.
 */
export function splitStreamingMarkdownBlocks(source: string): StreamingMarkdownBlocks {
  if (!source) {
    return { completed: [], tail: "" };
  }
  const state = advanceStreamingMarkdownBlocks(createStreamingMarkdownBlocksState(), source);
  return { completed: state.completed, tail: state.tail };
}
