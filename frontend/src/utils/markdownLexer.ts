/**
 * Lightweight, zero-dependency GitHub Flavored Markdown (GFM) block and inline
 * lexer tailored to the exact token set rendered by `Markdown.tsx`.
 *
 * - Linear-time scanning with bounded lookahead (no catastrophic backtracking).
 * - Two-pass document lexing for cross-block reference link definitions.
 * - Raw HTML blocks and inline HTML tags are discarded during lexing.
 * - Literal source characters inside codespans and code blocks are preserved.
 */

export interface HeadingToken {
  type: "heading";
  depth: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  tokens: InlineToken[];
}

export interface ParagraphToken {
  type: "paragraph";
  text: string;
  tokens: InlineToken[];
}

export interface BlockquoteToken {
  type: "blockquote";
  tokens: BlockToken[];
}

export interface CodeToken {
  type: "code";
  text: string;
  lang?: string;
}

export interface CheckboxToken {
  type: "checkbox";
  checked: boolean;
}

export interface ListItemToken {
  type: "list_item";
  task: boolean;
  checked?: boolean;
  loose: boolean;
  tokens: BlockToken[];
}

export interface ListToken {
  type: "list";
  ordered: boolean;
  start?: number;
  loose: boolean;
  items: ListItemToken[];
}

export interface HrToken {
  type: "hr";
}

export interface TableCellToken {
  text: string;
  tokens: InlineToken[];
}

export interface TableToken {
  type: "table";
  align: Array<"left" | "center" | "right" | null>;
  header: TableCellToken[];
  rows: TableCellToken[][];
}

export interface TextToken {
  type: "text";
  text: string;
  tokens?: InlineToken[];
}

export interface EscapeToken {
  type: "escape";
  text: string;
}

export interface StrongToken {
  type: "strong";
  text: string;
  tokens: InlineToken[];
}

export interface EmToken {
  type: "em";
  text: string;
  tokens: InlineToken[];
}

export interface DelToken {
  type: "del";
  text: string;
  tokens: InlineToken[];
}

export interface CodespanToken {
  type: "codespan";
  text: string;
}

export interface BrToken {
  type: "br";
}

export interface LinkToken {
  type: "link";
  href: string;
  title?: string | null;
  text: string;
  tokens: InlineToken[];
}

export interface ImageToken {
  type: "image";
  href: string;
  title?: string | null;
  text: string;
}

export type InlineToken =
  | TextToken
  | EscapeToken
  | StrongToken
  | EmToken
  | DelToken
  | CodespanToken
  | BrToken
  | LinkToken
  | ImageToken;

export type BlockToken =
  | HeadingToken
  | ParagraphToken
  | BlockquoteToken
  | CodeToken
  | ListToken
  | CheckboxToken
  | HrToken
  | TableToken
  | TextToken;

export type Token = BlockToken | InlineToken;

interface RefLink {
  href: string;
  title: string | null;
}

type RefLinkMap = Map<string, RefLink>;

const ASCII_PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const HTML_BLOCK_TAG_RE =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s>]|\/?>|$)/i;
const BLANK_RE = /^[ \t]*$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const QUOTE_RE = /^ {0,3}>[ \t]?/;
const LIST_RE = /^( {0,3})(?:([-+*])|(\d{1,9})([.)]))(?:([ \t]+)(.*)|())$/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const HTML1_OPEN_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const SCHEME_AUTO_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/;
const EMAIL_AUTO_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;
const PUNCT_RE = /[\p{P}\p{S}]/u;

function normLabel(label: string): string {
  return label.trim().replace(/[ \t\n]+/g, " ").toLowerCase();
}

function unescape(value: string): string {
  if (!value.includes("\\")) return value;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "\\" && i + 1 < value.length && ASCII_PUNCT.includes(value[i + 1])) {
      out += value[i + 1];
      i += 1;
    } else {
      out += value[i];
    }
  }
  return out;
}

function indentCols(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") cols += 1;
    else if (line[i] === "\t") cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

function stripCols(line: string, maxCols: number): string {
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < maxCols) {
    if (line[i] === " ") {
      cols += 1;
      i += 1;
    } else if (line[i] === "\t") {
      const tab = 4 - (cols % 4);
      if (cols + tab <= maxCols) {
        cols += tab;
        i += 1;
      } else {
        return " ".repeat(cols + tab - maxCols) + line.slice(i + 1);
      }
    } else {
      break;
    }
  }
  return line.slice(i);
}

function isOpenFence(line: string): RegExpMatchArray | null {
  const m = line.match(FENCE_RE);
  return m && !(m[2][0] === "`" && m[3].includes("`")) ? m : null;
}

// ---------------------------------------------------------------------------
// Table helpers
// ---------------------------------------------------------------------------

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === "\\"; k -= 1) bs += 1;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "\\" && i + 1 < s.length && s[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlign(line: string): Array<"left" | "center" | "right" | null> | null {
  const s = line.trim();
  if (!s || !s.includes("-") || /[^|\-: \t]/.test(s)) return null;
  const parts = splitTableRow(s);
  if (parts.length === 0 || (parts.length === 1 && !s.includes("|"))) return null;
  const align: Array<"left" | "center" | "right" | null> = [];
  for (const p of parts) {
    if (!/^:?-+:?$/.test(p)) return null;
    const l = p.startsWith(":");
    const r = p.endsWith(":");
    align.push(l && r ? "center" : l ? "left" : r ? "right" : null);
  }
  return align;
}

// ---------------------------------------------------------------------------
// HTML block & inline tag scanner (linear, no backtracking)
// ---------------------------------------------------------------------------

function scanInlineHtml(src: string, start: number): number {
  const n = src.length;
  if (start + 2 >= n || src[start] !== "<") return -1;

  const ch1 = src[start + 1];
  if (ch1 === "!") {
    if (src.startsWith("<!--", start)) {
      const c = src.indexOf("-->", start + 4);
      return c === -1 ? -1 : c + 3;
    }
    if (src.startsWith("<![CDATA[", start)) {
      const c = src.indexOf("]]>", start + 9);
      return c === -1 ? -1 : c + 3;
    }
    if (/[A-Za-z]/.test(src[start + 2] ?? "")) {
      const c = src.indexOf(">", start + 3);
      return c === -1 ? -1 : c + 1;
    }
    return -1;
  }
  if (ch1 === "?") {
    const c = src.indexOf("?>", start + 2);
    return c === -1 ? -1 : c + 2;
  }
  if (ch1 === "/") {
    let i = start + 2;
    if (!/[A-Za-z]/.test(src[i] ?? "")) return -1;
    while (i < n && /[A-Za-z0-9-]/.test(src[i])) i += 1;
    while (i < n && /[ \t\n]/.test(src[i])) i += 1;
    return src[i] === ">" ? i + 1 : -1;
  }

  let i = start + 1;
  if (!/[A-Za-z]/.test(src[i] ?? "")) return -1;
  while (i < n && /[A-Za-z0-9-]/.test(src[i])) i += 1;

  while (i < n) {
    const ws = i;
    while (i < n && /[ \t\n]/.test(src[i])) i += 1;
    if (i >= n) return -1;
    if (src[i] === ">") return i + 1;
    if (src[i] === "/" && src[i + 1] === ">") return i + 2;
    if (i === ws || !/[A-Za-z_:]/.test(src[i])) return -1;
    while (i < n && /[A-Za-z0-9_.:-]/.test(src[i])) i += 1;
    let j = i;
    while (j < n && /[ \t\n]/.test(src[j])) j += 1;
    if (src[j] === "=") {
      j += 1;
      while (j < n && /[ \t\n]/.test(src[j])) j += 1;
      if (j >= n) return -1;
      const q = src[j];
      if (q === '"' || q === "'") {
        const endQ = src.indexOf(q, j + 1);
        if (endQ === -1) return -1;
        i = endQ + 1;
      } else {
        const vs = j;
        while (j < n && !/[ \t\n"'=<>`]/.test(src[j])) j += 1;
        if (j === vs) return -1;
        i = j;
      }
    }
  }
  return -1;
}

function htmlBlockType(line: string): number {
  const s = line.trimStart();
  if (line.length - s.length > 3 || !s.startsWith("<")) return 0;
  if (HTML1_OPEN_RE.test(line)) return 1;
  if (s.startsWith("<!--")) return 2;
  if (s.startsWith("<?")) return 3;
  if (/^<![A-Z]/.test(s)) return 4;
  if (s.startsWith("<![CDATA[")) return 5;
  if (HTML_BLOCK_TAG_RE.test(line)) return 6;
  const end = scanInlineHtml(s, 0);
  if (end !== -1 && BLANK_RE.test(s.slice(end))) return 7;
  return 0;
}

// ---------------------------------------------------------------------------
// Shared destination / title parsing (used by ref defs and inline links)
// ---------------------------------------------------------------------------

function parseDest(src: string, start: number): { href: string; end: number } | null {
  const n = src.length;
  if (start >= n) return null;
  if (src[start] === "<") {
    for (let i = start + 1; i < n; i += 1) {
      if (src[i] === "\\" && i + 1 < n) {
        i += 1;
      } else if (src[i] === "\n" || src[i] === "<") {
        return null;
      } else if (src[i] === ">") {
        return { href: unescape(src.slice(start + 1, i)), end: i + 1 };
      }
    }
    return null;
  }
  let i = start;
  let depth = 0;
  while (i < n && !/[ \t\n]/.test(src[i])) {
    if (src[i] === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
    i += 1;
  }
  if (i === start || depth !== 0) return null;
  return { href: unescape(src.slice(start, i)), end: i };
}

function parseTitle(src: string, start: number): { title: string; end: number } | null {
  if (start + 1 >= src.length) return null;
  const open = src[start];
  const close = open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : "";
  if (!close) return null;
  for (let i = start + 1; i < src.length; i += 1) {
    if (src[i] === "\\" && i + 1 < src.length) {
      i += 1;
    } else if (src[i] === close) {
      return { title: unescape(src.slice(start + 1, i)), end: i + 1 };
    }
  }
  return null;
}

function tryParseRefDef(lines: string[], startIdx: number, links: RefLinkMap): number {
  const s = lines[startIdx].trimStart();
  if (lines[startIdx].length - s.length > 3 || !s.startsWith("[")) return 0;

  let close = -1;
  for (let i = 1; i < s.length; i += 1) {
    if (s[i] === "\\" && i + 1 < s.length) i += 1;
    else if (s[i] === "[") return 0;
    else if (s[i] === "]") {
      close = i;
      break;
    }
  }
  if (close <= 1 || s[close + 1] !== ":") return 0;
  const label = normLabel(s.slice(1, close));
  if (!label) return 0;

  let rest = s.slice(close + 2).trimStart();
  let consumed = 1;
  if (!rest && startIdx + 1 < lines.length && !BLANK_RE.test(lines[startIdx + 1])) {
    rest = lines[startIdx + 1].trimStart();
    consumed = 2;
  }
  const dest = parseDest(rest, 0);
  if (!dest) return 0;

  let title: string | null = null;
  const after = rest.slice(dest.end);
  const trimmedAfter = after.trim();
  if (trimmedAfter) {
    if (after[0] !== " " && after[0] !== "\t") return 0;
    const t = parseTitle(trimmedAfter, 0);
    if (!t || !BLANK_RE.test(trimmedAfter.slice(t.end))) return 0;
    title = t.title;
  } else if (startIdx + consumed < lines.length) {
    const next = lines[startIdx + consumed].trim();
    const t = parseTitle(next, 0);
    if (t && BLANK_RE.test(next.slice(t.end))) {
      title = t.title;
      consumed += 1;
    }
  }

  if (!links.has(label)) links.set(label, { href: dest.href, title });
  return consumed;
}

// ---------------------------------------------------------------------------
// List helper
// ---------------------------------------------------------------------------

interface ListMarker {
  ordered: boolean;
  delimiter: string;
  start: number;
  contentIndent: number;
  rest: string;
}

function matchListMarker(line: string): ListMarker | null {
  if (HR_RE.test(line)) return null;
  const m = line.match(LIST_RE);
  if (!m) return null;
  const indent = m[1].length;
  const ordered = m[3] !== undefined;
  const delimiter = ordered ? m[4] : m[2];
  const markerLen = ordered ? m[3].length + 1 : 1;
  const spaces = m[5] ?? "";
  const rest = m[6] ?? "";
  const cols = indentCols(spaces);
  const contentIndent =
    rest.length === 0 || cols > 4 ? indent + markerLen + 1 : indent + markerLen + Math.max(cols, 1);
  return {
    ordered,
    delimiter,
    start: ordered ? Number.parseInt(m[3], 10) : 1,
    contentIndent,
    rest: cols > 4 ? " ".repeat(cols - 1) + rest : rest,
  };
}

// ---------------------------------------------------------------------------
// Block lexer
// ---------------------------------------------------------------------------

function canInterruptParagraph(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (
    BLANK_RE.test(line) ||
    ATX_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    isOpenFence(line)
  ) {
    return true;
  }
  const ht = htmlBlockType(line);
  if (ht >= 1 && ht <= 6) return true;
  const lm = matchListMarker(line);
  if (lm && (!lm.ordered || lm.start === 1) && lm.rest.trim().length > 0) return true;
  if (idx + 1 < lines.length) {
    const align = parseTableAlign(lines[idx + 1]);
    if (align && splitTableRow(line).length === align.length) return true;
  }
  return false;
}

function parseBlocks(lines: string[], links: RefLinkMap): BlockToken[] {
  const tokens: BlockToken[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (BLANK_RE.test(line)) {
      i += 1;
      continue;
    }

    // Indented code block
    if (indentCols(line) >= 4) {
      const code: string[] = [];
      let last = -1;
      while (i < lines.length) {
        if (BLANK_RE.test(lines[i])) {
          code.push("");
          i += 1;
        } else if (indentCols(lines[i]) >= 4) {
          code.push(stripCols(lines[i], 4));
          last = code.length - 1;
          i += 1;
        } else {
          break;
        }
      }
      if (last >= 0) tokens.push({ type: "code", text: code.slice(0, last + 1).join("\n") });
      continue;
    }

    // Fenced code block
    const fence = isOpenFence(line);
    if (fence) {
      const openIndent = fence[1].length;
      const ch = fence[2][0];
      const len = fence[2].length;
      const info = unescape(fence[3].trim());
      const code: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cm = lines[i].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (cm && cm[1][0] === ch && cm[1].length >= len) {
          i += 1;
          break;
        }
        code.push(openIndent > 0 ? stripCols(lines[i], openIndent) : lines[i]);
        i += 1;
      }
      tokens.push({ type: "code", lang: info || undefined, text: code.join("\n") });
      continue;
    }

    // ATX heading
    const atx = line.match(ATX_RE);
    if (atx) {
      const depth = atx[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const text = (atx[2] ?? "").trim().replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      tokens.push({ type: "heading", depth, text, tokens: [] });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      tokens.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Blockquote
    if (QUOTE_RE.test(line)) {
      const qlines: string[] = [];
      while (i < lines.length) {
        const qm = lines[i].match(QUOTE_RE);
        if (!qm) break;
        qlines.push(lines[i].slice(qm[0].length));
        i += 1;
      }
      tokens.push({ type: "blockquote", tokens: parseBlocks(qlines, links) });
      continue;
    }

    // Raw HTML block (discarded)
    const ht = htmlBlockType(line);
    if (ht > 0) {
      if (ht <= 5) {
        while (i < lines.length) {
          const cur = lines[i];
          i += 1;
          if (
            (ht === 1 && HTML1_CLOSE_RE.test(cur)) ||
            (ht === 2 && cur.includes("-->")) ||
            (ht === 3 && cur.includes("?>")) ||
            (ht === 4 && cur.includes(">")) ||
            (ht === 5 && cur.includes("]]>"))
          ) {
            break;
          }
        }
      } else {
        i += 1;
        while (i < lines.length && !BLANK_RE.test(lines[i])) i += 1;
      }
      continue;
    }

    // Reference link definition (collected & discarded)
    const defLines = tryParseRefDef(lines, i, links);
    if (defLines > 0) {
      i += defLines;
      continue;
    }

    // List
    const firstList = matchListMarker(line);
    if (firstList) {
      const { ordered, delimiter } = firstList;
      const start = ordered ? firstList.start : undefined;
      const rawItems: Array<{ lines: string[]; task: boolean; checked?: boolean }> = [];
      let loose = false;

      while (i < lines.length) {
        const m = matchListMarker(lines[i]);
        if (!m || m.ordered !== ordered || m.delimiter !== delimiter) break;

        let first = m.rest;
        let task = false;
        let checked: boolean | undefined;
        const tm = first.match(TASK_RE);
        if (tm) {
          task = true;
          checked = tm[1] !== " ";
          first = first.slice(tm[0].length);
        }

        const itemLines = [first];
        i += 1;
        let blanks = 0;

        while (i < lines.length) {
          if (BLANK_RE.test(lines[i])) {
            blanks += 1;
            i += 1;
            continue;
          }
          if (indentCols(lines[i]) >= m.contentIndent) {
            if (blanks > 0) {
              loose = true;
              for (let b = 0; b < blanks; b += 1) itemLines.push("");
              blanks = 0;
            }
            itemLines.push(stripCols(lines[i], m.contentIndent));
            i += 1;
            continue;
          }
          const next = matchListMarker(lines[i]);
          if (next && next.ordered === ordered && next.delimiter === delimiter) {
            if (blanks > 0) loose = true;
            break;
          }
          if (blanks === 0 && !canInterruptParagraph(lines, i)) {
            itemLines.push(lines[i].trimStart());
            i += 1;
            continue;
          }
          break;
        }

        rawItems.push({ lines: itemLines, task, checked });
      }

      const items: ListItemToken[] = rawItems.map((raw) => {
        let itemTokens = parseBlocks(raw.lines, links);
        if (!loose) {
          itemTokens = itemTokens.map((t) =>
            t.type === "paragraph" ? { type: "text", text: t.text, tokens: t.tokens } : t,
          );
        }
        if (raw.task) itemTokens.unshift({ type: "checkbox", checked: Boolean(raw.checked) });
        return { type: "list_item", task: raw.task, checked: raw.checked, loose, tokens: itemTokens };
      });

      tokens.push({ type: "list", ordered, start, loose, items });
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length) {
      const align = parseTableAlign(lines[i + 1]);
      if (align) {
        const hdr = splitTableRow(line);
        if (hdr.length === align.length) {
          const header: TableCellToken[] = hdr.map((text) => ({ text, tokens: [] }));
          const rows: TableCellToken[][] = [];
          i += 2;
          while (i < lines.length) {
            const rl = lines[i];
            if (
              BLANK_RE.test(rl) ||
              ATX_RE.test(rl) ||
              HR_RE.test(rl) ||
              QUOTE_RE.test(rl) ||
              isOpenFence(rl) ||
              matchListMarker(rl) !== null
            ) {
              break;
            }
            const rawCells = splitTableRow(rl);
            rows.push(align.map((_, c) => ({ text: rawCells[c] ?? "", tokens: [] })));
            i += 1;
          }
          tokens.push({ type: "table", align, header, rows });
          continue;
        }
      }
    }

    // Paragraph or Setext heading
    const para: string[] = [line.trimStart()];
    i += 1;
    let setext: 1 | 2 | null = null;
    while (i < lines.length) {
      if (BLANK_RE.test(lines[i])) break;
      const sm = lines[i].match(SETEXT_RE);
      if (sm) {
        setext = sm[1][0] === "=" ? 1 : 2;
        i += 1;
        break;
      }
      if (canInterruptParagraph(lines, i)) break;
      para.push(lines[i].trimStart());
      i += 1;
    }
    const text = para.join("\n");
    if (setext !== null) {
      tokens.push({ type: "heading", depth: setext, text: text.trim(), tokens: [] });
    } else if (text.length > 0) {
      tokens.push({ type: "paragraph", text, tokens: [] });
    }
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Inline helpers
// ---------------------------------------------------------------------------

function findMatchingBrackets(src: string): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  const n = src.length;
  for (let i = 0; i < n; i += 1) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < n) {
      i += 1;
    } else if (ch === "`") {
      let j = i;
      while (j < n && src[j] === "`") j += 1;
      const len = j - i;
      let k = j;
      let closed = -1;
      while (k < n) {
        if (src[k] === "`") {
          let m = k;
          while (m < n && src[m] === "`") m += 1;
          if (m - k === len) {
            closed = m;
            break;
          }
          k = m;
        } else {
          k += 1;
        }
      }
      i = (closed !== -1 ? closed : j) - 1;
    } else if (ch === "[") {
      stack.push(i);
    } else if (ch === "]" && stack.length > 0) {
      matches.set(stack.pop()!, i);
    }
  }
  return matches;
}

function parseInlineDest(
  src: string,
  openParen: number,
): { href: string; title: string | null; end: number } | null {
  const n = src.length;
  let i = openParen + 1;
  while (i < n && /[ \t\n]/.test(src[i])) i += 1;
  if (i >= n) return null;
  if (src[i] === ")") return { href: "", title: null, end: i + 1 };

  const dest = parseDest(src, i);
  if (!dest) return null;
  i = dest.end;

  const ws = i;
  while (i < n && /[ \t\n]/.test(src[i])) i += 1;
  if (src[i] === ")") return { href: dest.href, title: null, end: i + 1 };
  if (i === ws) return null;

  const t = parseTitle(src, i);
  if (!t) return null;
  i = t.end;
  while (i < n && /[ \t\n]/.test(src[i])) i += 1;
  return src[i] === ")" ? { href: dest.href, title: t.title, end: i + 1 } : null;
}

function scanBareUrl(src: string, start: number): { url: string; href: string; end: number } | null {
  if (start > 0 && !/[\s(*_~[]/.test(src[start - 1])) return null;
  const isHttp = src.startsWith("https://", start) || src.startsWith("http://", start);
  const isWww = !isHttp && src.startsWith("www.", start);
  if (!isHttp && !isWww) return null;

  const prefixLen = isHttp ? (src[start + 4] === "s" ? 8 : 7) : 4;
  let i = start + prefixLen;
  while (i < src.length && !/[\s<]/.test(src[i])) i += 1;

  let end = i;
  while (end > start + prefixLen) {
    const c = src[end - 1];
    if ("?!.,:*_~'\"".includes(c)) {
      end -= 1;
    } else if (c === ")") {
      let o = 0;
      let cl = 0;
      for (let k = start; k < end; k += 1) {
        if (src[k] === "(") o += 1;
        else if (src[k] === ")") cl += 1;
      }
      if (cl > o) end -= 1;
      else break;
    } else {
      break;
    }
  }
  if (end <= start + prefixLen) return null;
  const url = src.slice(start, end);
  const host = url.slice(isHttp ? prefixLen : 0).split(/[/?#]/)[0];
  if (!host || !host.includes(".")) return null;
  return { url, href: isWww ? `http://${url}` : url, end };
}

// ---------------------------------------------------------------------------
// Inline lexer with O(N) CommonMark delimiter stack
// ---------------------------------------------------------------------------

interface DelimNode {
  type: "delim";
  char: "*" | "_" | "~";
  length: number;
  origLength: number;
  canOpen: boolean;
  canClose: boolean;
}

type WorkingNode = InlineToken | DelimNode;

function pushText(nodes: WorkingNode[], text: string): void {
  if (!text) return;
  const prev = nodes[nodes.length - 1];
  if (prev && prev.type === "text" && !prev.tokens) prev.text += text;
  else nodes.push({ type: "text", text });
}

function rawText(tokens: InlineToken[]): string {
  let out = "";
  for (const t of tokens) {
    if ("text" in t && typeof t.text === "string") out += t.text;
  }
  return out;
}

function makeLinkOrImage(
  isImage: boolean,
  rawLabel: string,
  href: string,
  title: string | null,
  links: RefLinkMap,
  depth: number,
): InlineToken {
  if (isImage) {
    return { type: "image", href, title, text: unescape(rawLabel) };
  }
  return {
    type: "link",
    href,
    title,
    text: rawLabel,
    tokens: lexInline(rawLabel, links, depth + 1),
  };
}

function lexInline(src: string, links: RefLinkMap, depth = 0): InlineToken[] {
  if (!src) return [];
  if (depth > 32) return [{ type: "text", text: src }];

  const n = src.length;
  const nodes: WorkingNode[] = [];
  const delimIndices: number[] = [];
  const noCloseTick = new Set<number>();
  const brackets = src.includes("[") && src.includes("]") ? findMatchingBrackets(src) : null;

  let i = 0;
  while (i < n) {
    const ch = src[i];

    // Backslash escape / hard break
    if (ch === "\\" && i + 1 < n) {
      const next = src[i + 1];
      if (next === "\n") {
        nodes.push({ type: "br" });
        i += 2;
        while (i < n && src[i] === " ") i += 1;
        continue;
      }
      if (ASCII_PUNCT.includes(next)) {
        nodes.push({ type: "escape", text: next });
        i += 2;
        continue;
      }
    }

    // Hard line break (2+ spaces + \n)
    if (ch === " ") {
      let j = i;
      while (j < n && src[j] === " ") j += 1;
      if (j - i >= 2 && src[j] === "\n") {
        nodes.push({ type: "br" });
        i = j + 1;
        while (i < n && src[i] === " ") i += 1;
        continue;
      }
    }

    // Inline codespan
    if (ch === "`") {
      let j = i;
      while (j < n && src[j] === "`") j += 1;
      const len = j - i;
      if (!noCloseTick.has(len)) {
        let k = j;
        let close = -1;
        while (k < n) {
          if (src[k] === "`") {
            let m = k;
            while (m < n && src[m] === "`") m += 1;
            if (m - k === len) {
              close = k;
              break;
            }
            k = m;
          } else {
            k += 1;
          }
        }
        if (close !== -1) {
          let code = src.slice(j, close).replace(/\n/g, " ");
          if (code.length >= 2 && code[0] === " " && code[code.length - 1] === " " && /[^ ]/.test(code)) {
            code = code.slice(1, -1);
          }
          nodes.push({ type: "codespan", text: code });
          i = close + len;
          continue;
        }
        noCloseTick.add(len);
      }
      pushText(nodes, src.slice(i, j));
      i = j;
      continue;
    }

    // Autolink or inline raw HTML (discarded)
    if (ch === "<") {
      const gt = src.indexOf(">", i + 1);
      if (gt !== -1) {
        const inner = src.slice(i + 1, gt);
        if (!inner.includes("<") && !inner.includes("\n")) {
          if (SCHEME_AUTO_RE.test(inner)) {
            nodes.push({ type: "link", href: inner, title: null, text: inner, tokens: [{ type: "text", text: inner }] });
            i = gt + 1;
            continue;
          }
          if (EMAIL_AUTO_RE.test(inner)) {
            nodes.push({ type: "link", href: `mailto:${inner}`, title: null, text: inner, tokens: [{ type: "text", text: inner }] });
            i = gt + 1;
            continue;
          }
        }
      }
      const htmlEnd = scanInlineHtml(src, i);
      if (htmlEnd !== -1) {
        i = htmlEnd;
        continue;
      }
      pushText(nodes, "<");
      i += 1;
      continue;
    }

    // Link / Image
    if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
      const isImg = ch === "!";
      const open = isImg ? i + 1 : i;
      const close = brackets?.get(open);
      if (close !== undefined) {
        const label = src.slice(open + 1, close);
        const after = close + 1;
        if (src[after] === "(") {
          const parsed = parseInlineDest(src, after);
          if (parsed) {
            nodes.push(makeLinkOrImage(isImg, label, parsed.href, parsed.title, links, depth));
            i = parsed.end;
            continue;
          }
        }
        if (src[after] === "[") {
          const refClose = brackets?.get(after);
          if (refClose !== undefined) {
            const def = links.get(normLabel(src.slice(after + 1, refClose) || label));
            if (def) {
              nodes.push(makeLinkOrImage(isImg, label, def.href, def.title, links, depth));
              i = refClose + 1;
              continue;
            }
          }
        }
        if (links.size > 0) {
          const def = links.get(normLabel(label));
          if (def) {
            nodes.push(makeLinkOrImage(isImg, label, def.href, def.title, links, depth));
            i = close + 1;
            continue;
          }
        }
      }
      pushText(nodes, ch);
      i += 1;
      continue;
    }

    // Bare URL autolink
    if (ch === "h" || ch === "w") {
      const bare = scanBareUrl(src, i);
      if (bare) {
        nodes.push({ type: "link", href: bare.href, title: null, text: bare.url, tokens: [{ type: "text", text: bare.url }] });
        i = bare.end;
        continue;
      }
    }

    // Emphasis / Strikethrough delimiters
    if (ch === "*" || ch === "_" || ch === "~") {
      let j = i;
      while (j < n && src[j] === ch) j += 1;
      const len = j - i;
      if (ch === "~" && len > 2) {
        pushText(nodes, src.slice(i, j));
        i = j;
        continue;
      }
      const prev = src[i - 1];
      const next = src[j];
      const bWs = prev === undefined || /\s/.test(prev);
      const aWs = next === undefined || /\s/.test(next);
      const bP = prev !== undefined && (ASCII_PUNCT.includes(prev) || PUNCT_RE.test(prev));
      const aP = next !== undefined && (ASCII_PUNCT.includes(next) || PUNCT_RE.test(next));
      const lf = !aWs && (!aP || bWs || bP);
      const rf = !bWs && (!bP || aWs || aP);
      const canOpen = ch === "_" ? lf && (!rf || bP) : lf;
      const canClose = ch === "_" ? rf && (!lf || aP) : rf;
      if (canOpen || canClose) {
        delimIndices.push(nodes.length);
        nodes.push({ type: "delim", char: ch, length: len, origLength: len, canOpen, canClose });
      } else {
        pushText(nodes, src.slice(i, j));
      }
      i = j;
      continue;
    }

    // Plain text scan
    const start = i;
    i += 1;
    while (i < n && !'\\`<[!*_~ hw'.includes(src[i])) i += 1;
    pushText(nodes, src.slice(start, i));
  }

  return resolveDelimiters(nodes, delimIndices);
}

function resolveDelimiters(nodes: WorkingNode[], delimIndices: number[]): InlineToken[] {
  if (delimIndices.length === 0) return nodes as InlineToken[];

  const delims = delimIndices.map((nodeIdx) => ({
    nodeIdx,
    ...(nodes[nodeIdx] as DelimNode),
    active: true,
  }));

  const consumed = new Uint8Array(nodes.length);
  const replacements = new Map<number, { end: number; token: InlineToken }>();
  const bottom = new Map<string, number>();

  for (let c = 0; c < delims.length; ) {
    const closer = delims[c];
    if (!closer.active || !closer.canClose || closer.length === 0) {
      c += 1;
      continue;
    }
    const key = `${closer.char}:${closer.origLength % 3}:${closer.canOpen ? 1 : 0}`;
    const min = bottom.get(key) ?? -1;
    let match = -1;
    for (let k = c - 1; k > min; k -= 1) {
      const o = delims[k];
      if (!o.active || !o.canOpen || o.length === 0 || o.char !== closer.char) continue;
      if (closer.char === "~") {
        if (o.length !== closer.length) continue;
      } else if (
        (o.canClose || closer.canOpen) &&
        closer.origLength % 3 !== 0 &&
        (o.origLength + closer.origLength) % 3 === 0
      ) {
        continue;
      }
      match = k;
      break;
    }

    if (match === -1) {
      bottom.set(key, c - 1);
      if (!closer.canOpen) closer.active = false;
      c += 1;
      continue;
    }

    const opener = delims[match];
    const use = closer.char === "~" ? closer.length : opener.length >= 2 && closer.length >= 2 ? 2 : 1;
    opener.length -= use;
    closer.length -= use;
    for (let k = match + 1; k < c; k += 1) delims[k].active = false;

    const inner = materialize(nodes, consumed, replacements, opener.nodeIdx + 1, closer.nodeIdx);
    const wrapped: InlineToken =
      closer.char === "~"
        ? { type: "del", text: rawText(inner), tokens: inner }
        : use === 2
          ? { type: "strong", text: rawText(inner), tokens: inner }
          : { type: "em", text: rawText(inner), tokens: inner };

    for (let idx = opener.nodeIdx + 1; idx < closer.nodeIdx; idx += 1) {
      consumed[idx] = 1;
      replacements.delete(idx);
    }
    const aStart = opener.length === 0 ? opener.nodeIdx : opener.nodeIdx + 1;
    const aEnd = closer.length === 0 ? closer.nodeIdx : closer.nodeIdx - 1;
    if (opener.length === 0) consumed[opener.nodeIdx] = 1;
    if (closer.length === 0) consumed[closer.nodeIdx] = 1;
    replacements.set(
      aStart <= aEnd ? aStart : opener.nodeIdx,
      { end: aStart <= aEnd ? aEnd : closer.nodeIdx, token: wrapped },
    );
    (nodes[opener.nodeIdx] as DelimNode).length = opener.length;
    (nodes[closer.nodeIdx] as DelimNode).length = closer.length;

    if (closer.length === 0) c += 1;
  }

  return materialize(nodes, consumed, replacements, 0, nodes.length);
}

function materialize(
  nodes: WorkingNode[],
  consumed: Uint8Array,
  replacements: Map<number, { end: number; token: InlineToken }>,
  start: number,
  end: number,
): InlineToken[] {
  const out: InlineToken[] = [];
  for (let i = start; i < end; ) {
    const rep = replacements.get(i);
    if (rep) {
      out.push(rep.token);
      i = rep.end + 1;
      continue;
    }
    if (!consumed[i]) {
      const node = nodes[i];
      if (node.type === "delim") {
        if (node.length > 0) pushText(out, node.char.repeat(node.length));
      } else if (node.type === "text" && !node.tokens) {
        pushText(out, node.text);
      } else {
        out.push(node);
      }
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pass 2: Populate inline tokens across all block tokens
// ---------------------------------------------------------------------------

function populateInline(blocks: BlockToken[], links: RefLinkMap): void {
  for (const tok of blocks) {
    if (tok.type === "heading" || tok.type === "paragraph" || tok.type === "text") {
      tok.tokens = lexInline(tok.text, links);
    } else if (tok.type === "blockquote") {
      populateInline(tok.tokens, links);
    } else if (tok.type === "list") {
      for (const item of tok.items) populateInline(item.tokens, links);
    } else if (tok.type === "table") {
      for (const cell of tok.header) cell.tokens = lexInline(cell.text, links);
      for (const row of tok.rows) {
        for (const cell of row) cell.tokens = lexInline(cell.text, links);
      }
    }
  }
}

export function lexMarkdown(source: string): BlockToken[] {
  if (!source) return [];
  const lines = (source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source).split("\n");
  const links: RefLinkMap = new Map();
  const blocks = parseBlocks(lines, links);
  populateInline(blocks, links);
  return blocks;
}
