import {
  Fragment,
  memo,
  startTransition,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import { Lexer, type Token, type Tokens } from "marked";
import {
  splitStreamingMarkdownBlocksIncremental,
  type StreamingMarkdownBlockState,
} from "../utils/markdownBlocks";

const MARKED_OPTIONS = { gfm: true, breaks: false } as const;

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
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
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
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

type ClassifiedHref =
  | { kind: "internal"; href: string }
  | { kind: "external"; href: string }
  | { kind: "mailto"; href: string }
  | { kind: "unsafe" };

function classifyHref(rawHref: string | undefined): ClassifiedHref {
  if (!rawHref) return { kind: "unsafe" };
  const trimmed = rawHref.trim();
  if (!trimmed) return { kind: "unsafe" };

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
  if (HAS_SCHEME_RE.test(normalized) || normalized.startsWith("//")) {
    return { kind: "unsafe" };
  }
  return { kind: "unsafe" };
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

function renderInlineTokens(
  tokens: Token[] | undefined,
  navigate: NavigateFunction,
  animate = false,
): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(
            <Fragment key={i}>{renderInlineTokens(textToken.tokens, navigate, animate)}</Fragment>,
          );
        } else {
          out.push(
            <Fragment key={i}>{textNode(decodeHtmlEntities(textToken.text), animate)}</Fragment>,
          );
        }
        break;
      }
      case "escape": {
        const escToken = token as Tokens.Escape;
        out.push(<Fragment key={i}>{textNode(escToken.text, animate)}</Fragment>);
        break;
      }
      case "strong": {
        const strongToken = token as Tokens.Strong;
        out.push(<strong key={i}>{renderInlineTokens(strongToken.tokens, navigate, animate)}</strong>);
        break;
      }
      case "em": {
        const emToken = token as Tokens.Em;
        out.push(<em key={i}>{renderInlineTokens(emToken.tokens, navigate, animate)}</em>);
        break;
      }
      case "del": {
        const delToken = token as Tokens.Del;
        out.push(<del key={i}>{renderInlineTokens(delToken.tokens, navigate, animate)}</del>);
        break;
      }
      case "codespan": {
        const codeToken = token as Tokens.Codespan;
        out.push(<code key={i}>{codeToken.text}</code>);
        break;
      }
      case "br": {
        out.push(<br key={i} />);
        break;
      }
      case "link": {
        const linkToken = token as Tokens.Link;
        const children =
          linkToken.tokens && linkToken.tokens.length > 0
            ? renderInlineTokens(linkToken.tokens, navigate, animate)
            : textNode(decodeHtmlEntities(linkToken.text), animate);
        const title = linkToken.title || undefined;
        const classified = classifyHref(linkToken.href);

        if (classified.kind === "internal") {
          out.push(
            <a
              key={i}
              href={classified.href}
              title={title}
              onClick={(e) => {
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
        const imgToken = token as Tokens.Image;
        const classified = classifyHref(imgToken.href);
        if (classified.kind === "internal" || classified.kind === "external") {
          out.push(
            <img
              key={i}
              src={classified.href}
              alt={decodeHtmlEntities(imgToken.text)}
              title={imgToken.title || undefined}
            />,
          );
        }
        break;
      }
      case "html": {
        // Never inject raw HTML into the DOM.
        break;
      }
      default: {
        if ("tokens" in token && Array.isArray(token.tokens)) {
          out.push(
            <Fragment key={i}>
              {renderInlineTokens(token.tokens as Token[], navigate, animate)}
            </Fragment>,
          );
        } else if ("text" in token && typeof token.text === "string") {
          out.push(<Fragment key={i}>{textNode(decodeHtmlEntities(token.text), animate)}</Fragment>);
        }
        break;
      }
    }
  }

  return out;
}

function renderHeading(
  token: Tokens.Heading,
  key: number,
  navigate: NavigateFunction,
  animate: boolean,
): ReactNode {
  const children = renderInlineTokens(token.tokens, navigate, animate);
  switch (token.depth) {
    case 1:
      return <h1 key={key}>{children}</h1>;
    case 2:
      return <h2 key={key}>{children}</h2>;
    case 3:
      return <h3 key={key}>{children}</h3>;
    case 4:
      return <h4 key={key}>{children}</h4>;
    case 5:
      return <h5 key={key}>{children}</h5>;
    default:
      return <h6 key={key}>{children}</h6>;
  }
}

function renderBlockTokens(
  tokens: Token[],
  navigate: NavigateFunction,
  animate = false,
): ReactNode[] {
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    switch (token.type) {
      case "space":
      case "def":
      case "html": {
        // Skip whitespace separators, link definitions, and raw HTML blocks.
        break;
      }
      case "heading": {
        out.push(renderHeading(token as Tokens.Heading, i, navigate, animate));
        break;
      }
      case "paragraph": {
        const pToken = token as Tokens.Paragraph;
        out.push(<p key={i}>{renderInlineTokens(pToken.tokens, navigate, animate)}</p>);
        break;
      }
      case "blockquote": {
        const bqToken = token as Tokens.Blockquote;
        out.push(<blockquote key={i}>{renderBlockTokens(bqToken.tokens, navigate, animate)}</blockquote>);
        break;
      }
      case "code": {
        const codeToken = token as Tokens.Code;
        const lang = codeToken.lang ? codeToken.lang.trim().split(/\s+/)[0] : "";
        out.push(
          <pre key={i}>
            <code className={lang ? `language-${lang}` : undefined}>{codeToken.text}</code>
          </pre>,
        );
        break;
      }
      case "list": {
        const listToken = token as Tokens.List;
        const items = listToken.items.map((item, itemIdx) => (
          <li key={itemIdx}>{renderBlockTokens(item.tokens, navigate, animate)}</li>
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
        const cbToken = token as Tokens.Checkbox;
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
        const tableToken = token as Tokens.Table;
        out.push(
          <table key={i}>
            <thead>
              <tr>
                {tableToken.header.map((cell, cIdx) => {
                  const align = tableToken.align[cIdx];
                  return (
                    <th key={cIdx} style={align ? { textAlign: align } : undefined}>
                      {renderInlineTokens(cell.tokens, navigate, animate)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            {tableToken.rows.length > 0 && (
              <tbody>
                {tableToken.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => {
                      const align = tableToken.align[cIdx];
                      return (
                        <td key={cIdx} style={align ? { textAlign: align } : undefined}>
                          {renderInlineTokens(cell.tokens, navigate, animate)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            )}
          </table>,
        );
        break;
      }
      case "text": {
        // Tight list items emit block-level `text` tokens carrying inline `tokens`.
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(
            <Fragment key={i}>{renderInlineTokens(textToken.tokens, navigate, animate)}</Fragment>,
          );
        } else {
          out.push(
            <Fragment key={i}>{textNode(decodeHtmlEntities(textToken.text), animate)}</Fragment>,
          );
        }
        break;
      }
      default: {
        if ("tokens" in token && Array.isArray(token.tokens)) {
          out.push(
            <Fragment key={i}>
              {renderBlockTokens(token.tokens as Token[], navigate, animate)}
            </Fragment>,
          );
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
 * is re-lexed through `marked`. Once streaming finishes (`streaming` is false),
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
  animate = false,
}: {
  content: string;
  navigate: NavigateFunction;
  animate?: boolean;
}) {
  const tokens = useMemo(() => Lexer.lex(content, MARKED_OPTIONS), [content]);
  return <>{renderBlockTokens(tokens, navigate, animate)}</>;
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
  const navigate = useNavigate();
  const blockStateRef = useRef<StreamingMarkdownBlockState | null>(null);

  // Defer the post-settle swap from streaming blocks to full-document Markdown
  // inside a non-blocking transition so settling never stalls user input.
  const [renderStreaming, setRenderStreaming] = useState(streaming);
  const [renderAnimate, setRenderAnimate] = useState(animate);

  useEffect(() => {
    if (streaming) {
      setRenderStreaming(true);
      setRenderAnimate(animate);
      return;
    }
    if (renderStreaming || renderAnimate) {
      startTransition(() => {
        setRenderStreaming(false);
        setRenderAnimate(false);
      });
    } else {
      blockStateRef.current = null;
    }
  }, [streaming, animate, renderStreaming, renderAnimate]);

  const effectiveStreaming = streaming || renderStreaming;
  const effectiveAnimate = streaming ? animate : renderAnimate;

  const blocks = useMemo(() => {
    if (!effectiveStreaming) return null;
    const next = splitStreamingMarkdownBlocksIncremental(children, blockStateRef.current);
    blockStateRef.current = next;
    return next;
  }, [effectiveStreaming, children]);

  if (blocks) {
    const reveal = effectiveAnimate ? " prose-reveal" : "";
    return (
      <div className={`prose-hub${compact ? " prose-chat" : ""}${reveal}`}>
        {blocks.completed.map((block, index) => (
          <MarkdownBlock
            key={index}
            content={block}
            navigate={navigate}
            animate={effectiveAnimate}
          />
        ))}
        {blocks.tail && (
          <MarkdownBlock
            key={blocks.completed.length}
            content={blocks.tail}
            navigate={navigate}
            animate={effectiveAnimate}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
      <MarkdownBlock content={children} navigate={navigate} />
    </div>
  );
}

export default memo(Markdown);
