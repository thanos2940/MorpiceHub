import { Fragment, memo, useMemo, type ReactNode } from "react";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import { Lexer, type Token, type Tokens } from "marked";
import { splitStreamingMarkdownBlocks } from "../utils/markdownBlocks";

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

function renderInlineTokens(tokens: Token[] | undefined, navigate: NavigateFunction): ReactNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: ReactNode[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(
            <Fragment key={i}>{renderInlineTokens(textToken.tokens, navigate)}</Fragment>,
          );
        } else {
          out.push(<Fragment key={i}>{decodeHtmlEntities(textToken.text)}</Fragment>);
        }
        break;
      }
      case "escape": {
        const escToken = token as Tokens.Escape;
        out.push(<Fragment key={i}>{escToken.text}</Fragment>);
        break;
      }
      case "strong": {
        const strongToken = token as Tokens.Strong;
        out.push(<strong key={i}>{renderInlineTokens(strongToken.tokens, navigate)}</strong>);
        break;
      }
      case "em": {
        const emToken = token as Tokens.Em;
        out.push(<em key={i}>{renderInlineTokens(emToken.tokens, navigate)}</em>);
        break;
      }
      case "del": {
        const delToken = token as Tokens.Del;
        out.push(<del key={i}>{renderInlineTokens(delToken.tokens, navigate)}</del>);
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
            ? renderInlineTokens(linkToken.tokens, navigate)
            : decodeHtmlEntities(linkToken.text);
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
            <Fragment key={i}>{renderInlineTokens(token.tokens as Token[], navigate)}</Fragment>,
          );
        } else if ("text" in token && typeof token.text === "string") {
          out.push(<Fragment key={i}>{decodeHtmlEntities(token.text)}</Fragment>);
        }
        break;
      }
    }
  }

  return out;
}

function renderHeading(token: Tokens.Heading, key: number, navigate: NavigateFunction): ReactNode {
  const children = renderInlineTokens(token.tokens, navigate);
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

function renderBlockTokens(tokens: Token[], navigate: NavigateFunction): ReactNode[] {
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
        out.push(renderHeading(token as Tokens.Heading, i, navigate));
        break;
      }
      case "paragraph": {
        const pToken = token as Tokens.Paragraph;
        out.push(<p key={i}>{renderInlineTokens(pToken.tokens, navigate)}</p>);
        break;
      }
      case "blockquote": {
        const bqToken = token as Tokens.Blockquote;
        out.push(<blockquote key={i}>{renderBlockTokens(bqToken.tokens, navigate)}</blockquote>);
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
          <li key={itemIdx}>{renderBlockTokens(item.tokens, navigate)}</li>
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
                      {renderInlineTokens(cell.tokens, navigate)}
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
                          {renderInlineTokens(cell.tokens, navigate)}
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
            <Fragment key={i}>{renderInlineTokens(textToken.tokens, navigate)}</Fragment>,
          );
        } else {
          out.push(<Fragment key={i}>{decodeHtmlEntities(textToken.text)}</Fragment>);
        }
        break;
      }
      default: {
        if ("tokens" in token && Array.isArray(token.tokens)) {
          out.push(
            <Fragment key={i}>{renderBlockTokens(token.tokens as Token[], navigate)}</Fragment>,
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
 */
const MarkdownBlock = memo(function MarkdownBlock({
  content,
  navigate,
}: {
  content: string;
  navigate: NavigateFunction;
}) {
  const tokens = useMemo(() => Lexer.lex(content, MARKED_OPTIONS), [content]);
  return <>{renderBlockTokens(tokens, navigate)}</>;
});

function Markdown({
  children,
  compact = false,
  streaming = false,
}: {
  children: string;
  compact?: boolean;
  streaming?: boolean;
}) {
  const navigate = useNavigate();

  const blocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(children) : null),
    [streaming, children],
  );

  if (blocks) {
    return (
      <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
        {blocks.completed.map((block, index) => (
          <MarkdownBlock key={index} content={block} navigate={navigate} />
        ))}
        {blocks.tail && <MarkdownBlock key="tail" content={blocks.tail} navigate={navigate} />}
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
