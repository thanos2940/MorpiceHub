import { memo, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Memoised on its text.
 *
 * A streaming answer re-renders the chat on every token. Without this, each
 * token re-ran the full remark/rehype parse for *every* message already on
 * screen — twenty messages meant twenty parses per token — which is what made
 * long answers stutter on a phone. The `components` map is memoised for the
 * same reason: a fresh object literal per render defeats any bail-out inside
 * ReactMarkdown.
 */
const REMARK_PLUGINS = [remarkGfm];

function Markdown({
  children,
  compact = false,
}: {
  children: string;
  compact?: boolean;
}) {
  const navigate = useNavigate();

  const components = useMemo<Components>(
    () => ({
      // External links open in a new tab; internal ones navigate smoothly via client-side router.
      a: ({ href, children: linkChildren, ...rest }) => {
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

  return (
    <div className={`prose-hub${compact ? " prose-chat" : ""}`}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

export default memo(Markdown);
