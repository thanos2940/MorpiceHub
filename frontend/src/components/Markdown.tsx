import { memo, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitStreamingMarkdownBlocks } from "../utils/markdownBlocks";

/**
 * Memoised on its text.
 *
 * A streaming answer re-renders the chat on every flushed chunk. While
 * `streaming` is true, completed top-level blocks are split out and rendered
 * through a `React.memo`-wrapped block component so only the active tail block
 * is re-parsed through remark/rehype. Once streaming finishes (`streaming` is
 * false), the full string renders in one pass so cross-block reference links
 * and exact full-document semantics are preserved. The `components` map is
 * memoised for the same reason: a fresh object literal per render defeats any
 * bail-out inside `MarkdownBlock` and `ReactMarkdown`.
 */
const REMARK_PLUGINS = [remarkGfm];

const MarkdownBlock = memo(function MarkdownBlock({
  content,
  components,
}: {
  content: string;
  components: Components;
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {content}
    </ReactMarkdown>
  );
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

  const components = useMemo<Components>(
    () => ({
      // External links open in a new tab; internal ones navigate smoothly via client-side router.
      a: ({ href, children: linkChildren, node: _node, ...rest }) => {
        const external = Boolean(href && /^https?:\/\//.test(href));
        if (!external && href && (href.startsWith("/") || href.startsWith("#"))) {
          return (
            <a
              href={href}
              {...rest}
              onClick={(e) => {
                e.preventDefault();
                navigate(href);
              }}
            >
              {linkChildren}
            </a>
          );
        }
        return (
          <a
            href={href}
            {...rest}
            {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            {linkChildren}
          </a>
        );
      },
    }),
    [navigate],
  );

  const blocks = useMemo(
    () => (streaming ? splitStreamingMarkdownBlocks(children) : null),
    [streaming, children],
  );

  if (blocks) {
    return (
      <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
        {blocks.completed.map((block, index) => (
          <MarkdownBlock key={index} content={block} components={components} />
        ))}
        {blocks.tail && (
          <MarkdownBlock key="tail" content={blocks.tail} components={components} />
        )}
      </div>
    );
  }

  return (
    <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

export default memo(Markdown);
