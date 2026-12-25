import { Fragment, Suspense, lazy, memo, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { NavigateFunction, To } from "react-router-dom";
import {
  resolveChatHref,
  shouldInterceptLinkClick,
  useChatNavigation,
} from "./ChatNavigationContext";
import {
  lexMarkdown,
  type BlockToken,
  type BlockquoteToken,
  type CheckboxToken,
  type CodeToken,
  type CodespanToken,
  type DelToken,
  type EmToken,
  type EscapeToken,
  type HeadingToken,
  type ImageToken,
  type InlineToken,
  type LinkToken,
  type ListToken,
  type ParagraphToken,
  type StrongToken,
  type TableToken,
  type TextToken,
} from "../utils/markdownLexer";
import { balanceStreamingInlineMarkdown } from "../utils/balanceInlineMarkdown";
import { splitStreamingMarkdownBlocks } from "../utils/markdownBlocks";

const MarkdownTableScroll = lazy(() => import("./MarkdownTableScroll"));

function renderTableFade(side: "left" | "right") {
  return (
    <div
      aria-hidden="true"
      data-scroll-fade={side}
      className={`pointer-events-none absolute inset-y-0 ${side}-0 w-10 bg-gradient-to-${side === "left" ? "r" : "l"} from-canvas via-canvas/80 to-transparent transition-opacity duration-200 opacity-0`}
    />
  );
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g;

function decodeHtmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (dec || hex) {
      const code = Number.parseInt(dec ?? hex!, dec ? 10 : 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (named && Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, named)) {
      return NAMED_ENTITIES[named];
    }
    return match;
  });
}

// Strip ASCII control characters and surrounding whitespace before inspecting URL schemes
// so obfuscated payloads like " \tJaVaScRiPt:alert(1)" or "java\nscript:..." are caught.
// eslint-disable-next-line no-control-regex
const CONTROL_AND_SPACE_RE = /[\u0000-\u001f\u007f\s]+/g;
const SAFE_EXTERNAL_SCHEME_RE = /^https?:\/\//i;
const SAFE_MAILTO_SCHEME_RE = /^mailto:/i;

type ClassifiedHref =
  | { kind: "internal"; href: string }
  | { kind: "external"; href: string }
  | { kind: "mailto"; href: string }
  | { kind: "unsafe" };

const UNSAFE_HREF: ClassifiedHref = { kind: "unsafe" };

function classifyHref(rawHref: string | undefined): ClassifiedHref {
  if (!rawHref) return UNSAFE_HREF;
  const trimmed = rawHref.trim();
  if (!trimmed) return UNSAFE_HREF;

  const normalized = trimmed.replace(CONTROL_AND_SPACE_RE, "");
  if (normalized.startsWith("#")) {
    return { kind: "internal", href: trimmed };
  }
  if (normalized.startsWith("/") && !normalized.startsWith("//")) {
    return { kind: "internal", href: trimmed };
  }
  if (SAFE_EXTERNAL_SCHEME_RE.test(normalized)) {
    return { kind: "external", href: trimmed };
  }
  if (SAFE_MAILTO_SCHEME_RE.test(normalized)) {
    return { kind: "mailto", href: trimmed };
  }
  return UNSAFE_HREF;
}

const WORD_SPLIT_RE = /(\s+)/;

/**
 * Wraps each word of a plain text run in a `.chat-word` span so a streaming
 * reply can fade words in one by one. Keys are positional, so words that were
 * already on screen keep their element (and finished animation) as more text
 * arrives; only newly added words mount and animate.
 */
function animatedText(text: string): ReactNode[] {
  const parts = text.split(WORD_SPLIT_RE);
  const out: ReactNode[] = [];
  for (let j = 0; j < parts.length; j += 1) {
    const part = parts[j];
    if (!part) continue;
    if (j % 2 === 1) {
      out.push(part);
    } else {
      out.push(
        <span key={j} className="chat-word">
          {part}
        </span>,
      );
    }
  }
  return out;
}

function textNode(text: string, animate: boolean): ReactNode {
  return animate ? animatedText(text) : text;
}

type ResolveHref = (to: To) => string;

const defaultResolveHref: ResolveHref = (to) => resolveChatHref(to, "");

function renderInlineTokens(
  tokens: InlineToken[] | undefined,
  navigate: NavigateFunction | null,
  resolveHref: ResolveHref,
  animate = false,
): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const kids = (inner?: InlineToken[]) =>
    renderInlineTokens(inner, navigate, resolveHref, animate);
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    switch (token.type) {
      case "text": {
        const textToken = token as TextToken;
        out.push(
          <Fragment key={i}>
            {textToken.tokens?.length
              ? kids(textToken.tokens)
              : textNode(decodeHtmlEntities(textToken.text), animate)}
          </Fragment>,
        );
        break;
      }
      case "escape": {
        const escToken = token as EscapeToken;
        out.push(<Fragment key={i}>{textNode(escToken.text, animate)}</Fragment>);
        break;
      }
      case "strong": {
        out.push(<strong key={i}>{kids((token as StrongToken).tokens)}</strong>);
        break;
      }
      case "em": {
        out.push(<em key={i}>{kids((token as EmToken).tokens)}</em>);
        break;
      }
      case "del": {
        out.push(<del key={i}>{kids((token as DelToken).tokens)}</del>);
        break;
      }
      case "codespan": {
        out.push(<code key={i}>{(token as CodespanToken).text}</code>);
        break;
      }
      case "br": {
        out.push(<br key={i} />);
        break;
      }
      case "link": {
        const linkToken = token as LinkToken;
        const children = linkToken.tokens?.length
          ? kids(linkToken.tokens)
          : textNode(decodeHtmlEntities(linkToken.text), animate);
        const title = linkToken.title || undefined;
        const classified = classifyHref(linkToken.href);

        if (classified.kind === "internal") {
          out.push(
            <a
              key={i}
              href={resolveHref(classified.href)}
              title={title}
              onClick={(e) => {
                if (!navigate || !shouldInterceptLinkClick(e)) return;
                e.preventDefault();
                navigate(classified.href);
              }}
            >
              {children}
            </a>,
          );
        } else if (classified.kind === "external") {
          out.push(
            <a
              key={i}
              href={classified.href}
              title={title}
              target="_blank"
              rel="noopener noreferrer"
            >
              {children}
            </a>,
          );
        } else if (classified.kind === "mailto") {
          out.push(
            <a key={i} href={classified.href} title={title}>
              {children}
            </a>,
          );
        } else {
          // Unsafe scheme (javascript:, data:, vbscript:, etc.): render text without an href.
          out.push(<span key={i}>{children}</span>);
        }
        break;
      }
      case "image": {
        const imgToken = token as ImageToken;
        const classified = classifyHref(imgToken.href);
        if (classified.kind === "internal" || classified.kind === "external") {
          out.push(
            <img
              key={i}
              src={classified.href}
              alt={decodeHtmlEntities(imgToken.text)}
              title={imgToken.title || undefined}
              loading="lazy"
              decoding="async"
              {...({ fetchpriority: "low" } as Record<string, string>)}
              className="max-w-full h-auto rounded-xl"
            />,
          );
        }
        break;
      }
      default: {
        const fallback = token as { tokens?: InlineToken[]; text?: string };
        if (Array.isArray(fallback.tokens)) {
          out.push(<Fragment key={i}>{kids(fallback.tokens)}</Fragment>);
        } else if (typeof fallback.text === "string") {
          out.push(<Fragment key={i}>{textNode(decodeHtmlEntities(fallback.text), animate)}</Fragment>);
        }
        break;
      }
    }
  }

  return out;
}

function renderBlockTokens(
  tokens: BlockToken[],
  navigate: NavigateFunction | null,
  resolveHref: ResolveHref,
  tableLabel: string,
  animate = false,
): ReactNode[] {
  const inline = (inner?: InlineToken[]) =>
    renderInlineTokens(inner, navigate, resolveHref, animate);
  const sub = (inner: BlockToken[]) =>
    renderBlockTokens(inner, navigate, resolveHref, tableLabel, animate);
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    switch (token.type) {
      case "heading": {
        const hToken = token as HeadingToken;
        const Tag = `h${Math.min(Math.max(hToken.depth, 1), 6)}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        out.push(<Tag key={i}>{inline(hToken.tokens)}</Tag>);
        break;
      }
      case "paragraph": {
        out.push(<p key={i}>{inline((token as ParagraphToken).tokens)}</p>);
        break;
      }
      case "blockquote": {
        out.push(<blockquote key={i}>{sub((token as BlockquoteToken).tokens)}</blockquote>);
        break;
      }
      case "code": {
        const codeToken = token as CodeToken;
        const lang = codeToken.lang ? codeToken.lang.trim().split(/\s+/)[0] : "";
        out.push(
          <pre key={i}>
            <code className={lang ? `language-${lang}` : undefined}>{codeToken.text}</code>
          </pre>,
        );
        break;
      }
      case "list": {
        const listToken = token as ListToken;
        const items = listToken.items.map((item, itemIdx) => (
          <li key={itemIdx}>{sub(item.tokens)}</li>
        ));
        if (listToken.ordered) {
          const start =
            typeof listToken.start === "number" && listToken.start !== 1
              ? listToken.start
              : undefined;
          out.push(
            <ol key={i} start={start}>
              {items}
            </ol>,
          );
        } else {
          out.push(<ul key={i}>{items}</ul>);
        }
        break;
      }
      case "checkbox": {
        const cbToken = token as CheckboxToken;
        out.push(
          <input key={i} type="checkbox" checked={Boolean(cbToken.checked)} disabled readOnly />,
        );
        break;
      }
      case "hr": {
        out.push(<hr key={i} />);
        break;
      }
      case "table": {
        const tableToken = token as TableToken;
        const renderCell = (cell: { tokens?: InlineToken[] }, cIdx: number, Tag: "th" | "td") => {
          const align = tableToken.align[cIdx];
          return (
            <Tag key={cIdx} style={align ? { textAlign: align } : undefined}>
              {inline(cell.tokens)}
            </Tag>
          );
        };
        const tableEl = (
          <table>
            <thead>
              <tr>{tableToken.header.map((cell, cIdx) => renderCell(cell, cIdx, "th"))}</tr>
            </thead>
            {tableToken.rows.length > 0 && (
              <tbody>
                {tableToken.rows.map((row, rIdx) => (
                  <tr key={rIdx}>{row.map((cell, cIdx) => renderCell(cell, cIdx, "td"))}</tr>
                ))}
              </tbody>
            )}
          </table>
        );
        const tableFallback = (
          <div className="prose-table-wrap relative max-w-full">
            <div
              tabIndex={0}
              role="region"
              aria-label={tableLabel}
              className="prose-table-scroll overflow-x-auto overscroll-x-contain scrollbar-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
            >
              {tableEl}
            </div>
            {renderTableFade("left")}
            {renderTableFade("right")}
          </div>
        );
        out.push(
          <Suspense key={i} fallback={tableFallback}>
            <MarkdownTableScroll>{tableEl}</MarkdownTableScroll>
          </Suspense>,
        );
        break;
      }
      case "text": {
        // Tight list items emit block-level `text` tokens carrying inline `tokens`.
        const textToken = token as TextToken;
        out.push(
          <Fragment key={i}>
            {textToken.tokens?.length
              ? inline(textToken.tokens)
              : textNode(decodeHtmlEntities(textToken.text), animate)}
          </Fragment>,
        );
        break;
      }
      default: {
        const fallback = token as { tokens?: BlockToken[] };
        if (Array.isArray(fallback.tokens)) {
          out.push(<Fragment key={i}>{sub(fallback.tokens)}</Fragment>);
        }
        break;
      }
    }
  }

  return out;
}

/**
 * Memoised on its text.
 *
 * A streaming answer re-renders the chat on every flushed chunk. While
 * `streaming` is true, completed top-level blocks are split out and rendered
 * through a `React.memo`-wrapped block component so only the active tail block
 * is re-lexed through the GFM lexer. Once streaming finishes (`streaming` is false),
 * the full string renders in one pass so cross-block reference links and exact
 * full-document semantics are preserved.
 *
 * With `animate` (only meaningful while streaming) each word is wrapped in a
 * `.chat-word` span and each new block gets `.prose-reveal` styling, so the
 * reply fades in word by word instead of popping in like a typewriter. The
 * active tail is keyed by the index it will take once completed, so the words
 * already on screen are not remounted (and re-animated) when it closes.
 */
const MarkdownBlock = memo(function MarkdownBlock({
  content,
  navigate,
  resolveHref,
  tableLabel,
  animate = false,
}: {
  content: string;
  navigate: NavigateFunction | null;
  resolveHref: ResolveHref;
  tableLabel: string;
  animate?: boolean;
}) {
  const tokens = useMemo(() => lexMarkdown(content), [content]);
  return <>{renderBlockTokens(tokens, navigate, resolveHref, tableLabel, animate)}</>;
});

function Markdown({
  children,
  compact = false,
  streaming = false,
  animate = false,
}: {
  children: string;
  compact?: boolean;
  streaming?: boolean;
  animate?: boolean;
}) {
  const { t } = useTranslation();
  const tableLabel = t("chat.scrollableTable", "Scrollable table");
  const chatNav = useChatNavigation();
  const navigate = chatNav?.navigate ?? null;
  const resolveHref = chatNav?.resolveHref ?? defaultResolveHref;

  const blocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(children) : null),
    [streaming, children],
  );

  const blockProps = { navigate, resolveHref, tableLabel };

  if (blocks) {
    const reveal = animate ? " prose-reveal" : "";
    const balancedTail = blocks.tail ? balanceStreamingInlineMarkdown(blocks.tail) : "";
    return (
      <div className={`prose-hub${compact ? " prose-chat" : ""}${reveal}`}>
        {blocks.completed.map((block, index) => (
          <MarkdownBlock key={index} content={block} animate={animate} {...blockProps} />
        ))}
        {balancedTail && (
          <MarkdownBlock
            key={blocks.completed.length}
            content={balancedTail}
            animate={animate}
            {...blockProps}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
      <MarkdownBlock content={children} {...blockProps} />
    </div>
  );
}

export default memo(Markdown);
