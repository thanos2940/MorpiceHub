export interface StreamingMarkdownBlocks {
  completed: string[];
  tail: string;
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

  const normalized = source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source;
  const lines = normalized.split("\n");
  const completed: string[] = [];

  let blockStart = 0;
  let blockKind: BlockKind = "none";
  let fence: FenceState | null = null;
  let blankRunStart = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isBlank = BLANK_LINE_RE.test(line);

    if (fence) {
      // A blank line or line with shallower quote depth closes a blockquote-nested fence.
      if (fence.quoteDepth > 0 && stripQuotePrefix(line).depth < fence.quoteDepth) {
        fence = null;
      } else if (matchesClosingFence(line, fence, blockKind === "ul" || blockKind === "ol")) {
        fence = null;
        continue;
      } else {
        continue;
      }
    }

    if (isBlank) {
      if (blockKind !== "none" && blankRunStart === -1) {
        blankRunStart = i;
      }
      continue;
    }

    // Non-blank line after one or more blank lines: decide whether to split.
    if (blankRunStart !== -1) {
      const isLastLine = i === lines.length - 1;
      if (!couldContinueBlock(blockKind, line, isLastLine)) {
        const blockText = lines.slice(blockStart, blankRunStart).join("\n");
        if (blockText.trim().length > 0) {
          completed.push(blockText);
        }
        blockStart = i;
        blockKind = classifyBlockStart(line);
      }
      blankRunStart = -1;
    } else if (blockKind === "none") {
      blockStart = i;
      blockKind = classifyBlockStart(line);
    }

    const opened = matchOpeningFence(line, blockKind === "ul" || blockKind === "ol");
    if (opened) {
      fence = opened;
    }
  }

  const tail = lines.slice(blockStart).join("\n");
  return { completed, tail };
}
