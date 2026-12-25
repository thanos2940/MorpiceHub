import {
  createContext,
  forwardRef,
  useContext,
  type AnchorHTMLAttributes,
  type MouseEvent,
} from "react";
import type { NavigateFunction, NavigateOptions, To } from "react-router-dom";

export interface ChatNavigationContextValue {
  navigate: NavigateFunction;
  resolveHref: (to: To) => string;
}

export const ChatNavigationContext = createContext<ChatNavigationContextValue | null>(null);
ChatNavigationContext.displayName = "ChatNavigationContext";

export function useChatNavigation(): ChatNavigationContextValue | null {
  return useContext(ChatNavigationContext);
}

/**
 * Normalizes a Vite `BASE_URL` or router basename into a leading-slash prefix
 * with no trailing slash (or `""` for root deployments).
 */
export function normalizeBasename(baseUrl?: string): string {
  if (!baseUrl) return "";
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function stringifyTo(to: To): string {
  if (typeof to === "string") return to;
  const pathname = to.pathname ?? "";
  const search = to.search ? (to.search.startsWith("?") ? to.search : `?${to.search}`) : "";
  const hash = to.hash ? (to.hash.startsWith("#") ? to.hash : `#${to.hash}`) : "";
  return `${pathname}${search}${hash}`;
}

/**
 * Resolves an internal router `To` target into an anchor `href`, prefixing
 * root-relative paths with `basename` when deployed under a subpath.
 */
export function resolveChatHref(to: To, basename: string): string {
  const path = stringifyTo(to);
  if (!path || path.startsWith("#")) return path;
  const normalizedBase = normalizeBasename(basename);
  if (!normalizedBase || !path.startsWith("/")) return path;
  if (
    path === normalizedBase ||
    path.startsWith(`${normalizedBase}/`) ||
    path.startsWith(`${normalizedBase}?`) ||
    path.startsWith(`${normalizedBase}#`)
  ) {
    return path;
  }
  return `${normalizedBase}${path}`;
}

/**
 * Returns true only for unmodified primary (left) clicks that should be
 * handled by client-side SPA navigation rather than native browser behavior.
 */
export function shouldInterceptLinkClick(
  event: Pick<
    MouseEvent<HTMLAnchorElement>,
    "defaultPrevented" | "button" | "metaKey" | "altKey" | "ctrlKey" | "shiftKey"
  >,
  target?: string,
): boolean {
  if (event.defaultPrevented) return false;
  if (event.button !== 0) return false;
  if (target && target !== "_self") return false;
  if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return false;
  return true;
}

export interface ChatLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  to: To;
  replace?: boolean;
  state?: unknown;
  preventScrollReset?: boolean;
}

/**
 * Anchor wrapper for the persistently mounted `ChatPage` subtree.
 *
 * Reads the ref-backed `ChatNavigationContext` instead of React Router's
 * `<Link>` so hidden chat links never subscribe to `LocationContext` or
 * re-render on non-chat route/query changes.
 */
export const ChatLink = forwardRef<HTMLAnchorElement, ChatLinkProps>(function ChatLink(
  { to, replace, state, preventScrollReset, target, download, onClick, ...rest },
  ref,
) {
  const nav = useContext(ChatNavigationContext);
  const href = nav ? nav.resolveHref(to) : resolveChatHref(to, "");

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (!nav || download !== undefined || !shouldInterceptLinkClick(event, target)) {
      return;
    }
    event.preventDefault();
    if (replace !== undefined || state !== undefined || preventScrollReset !== undefined) {
      const options: NavigateOptions = {};
      if (replace !== undefined) options.replace = replace;
      if (state !== undefined) options.state = state;
      if (preventScrollReset !== undefined) options.preventScrollReset = preventScrollReset;
      nav.navigate(to, options);
    } else {
      nav.navigate(to);
    }
  };

  return (
    <a
      {...rest}
      ref={ref}
      href={href}
      target={target}
      download={download}
      onClick={handleClick}
    />
  );
});
