import { useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import { normalizePathname } from "../prefetch";

export type RouteMetadataKey =
  | "chat"
  | "requests"
  | "subtitles"
  | "account"
  | "guides"
  | "guideDetail"
  | "admin"
  | "login"
  | "fallback";

export type RouteTitleKey =
  | "routes.titles.chat"
  | "routes.titles.requests"
  | "routes.titles.subtitles"
  | "routes.titles.account"
  | "routes.titles.guides"
  | "routes.titles.guideDetail"
  | "routes.titles.admin"
  | "routes.titles.login"
  | "routes.titles.fallback";

export interface RouteMetadata {
  key: RouteMetadataKey;
  pattern: string;
  titleKey: RouteTitleKey;
}

export interface ResolveRouteMetadataOptions {
  authenticated?: boolean;
  isAdmin?: boolean;
  loading?: boolean;
}

export const ROUTE_METADATA: Record<RouteMetadataKey, RouteMetadata> = {
  chat: {
    key: "chat",
    pattern: "/",
    titleKey: "routes.titles.chat",
  },
  requests: {
    key: "requests",
    pattern: "/requests",
    titleKey: "routes.titles.requests",
  },
  subtitles: {
    key: "subtitles",
    pattern: "/subtitles",
    titleKey: "routes.titles.subtitles",
  },
  account: {
    key: "account",
    pattern: "/account",
    titleKey: "routes.titles.account",
  },
  guides: {
    key: "guides",
    pattern: "/guides",
    titleKey: "routes.titles.guides",
  },
  guideDetail: {
    key: "guideDetail",
    pattern: "/guides/:guideId",
    titleKey: "routes.titles.guideDetail",
  },
  admin: {
    key: "admin",
    pattern: "/admin",
    titleKey: "routes.titles.admin",
  },
  login: {
    key: "login",
    pattern: "/login",
    titleKey: "routes.titles.login",
  },
  fallback: {
    key: "fallback",
    pattern: "*",
    titleKey: "routes.titles.fallback",
  },
};

/**
 * Resolves the canonical route metadata entry for a router-relative pathname.
 *
 * When `authenticated` is explicitly `false` (and not still `loading`), only
 * public `/guides` routes remain accessible and all other paths map to `login`,
 * matching the signed-out `<Routes>` tree in `App.tsx`.
 */
export function resolveRouteMetadata(
  pathname: string,
  options: ResolveRouteMetadataOptions = {},
): RouteMetadata {
  const normalized = normalizePathname(pathname);
  const { authenticated, isAdmin, loading = false } = options;

  if (normalized === "/guides") {
    return ROUTE_METADATA.guides;
  }
  if (normalized.startsWith("/guides/") && normalized.length > "/guides/".length) {
    return ROUTE_METADATA.guideDetail;
  }

  if (authenticated === false && !loading) {
    return ROUTE_METADATA.login;
  }

  if (normalized === "/") return ROUTE_METADATA.chat;
  if (normalized === "/requests") return ROUTE_METADATA.requests;
  if (normalized === "/subtitles") return ROUTE_METADATA.subtitles;
  if (normalized === "/account") return ROUTE_METADATA.account;
  if (normalized === "/admin" || normalized === "/status") {
    return isAdmin === false ? ROUTE_METADATA.chat : ROUTE_METADATA.admin;
  }
  if (normalized === "/login" || normalized === "/auth/callback") {
    return ROUTE_METADATA.login;
  }

  return ROUTE_METADATA.fallback;
}

export function formatRouteDocumentTitle(metadata: RouteMetadata, t: TFunction): string {
  const appTitle = t("routes.appTitle");
  if (metadata.key === "fallback") {
    return appTitle;
  }
  const pageTitle = t(metadata.titleKey);
  if (!pageTitle || pageTitle === appTitle) {
    return appTitle;
  }
  return t("routes.titleTemplate", { page: pageTitle });
}

export function formatRouteAnnouncement(metadata: RouteMetadata, t: TFunction): string {
  const pageTitle = t(metadata.titleKey);
  return t("routes.navigatedAnnouncement", { page: pageTitle });
}

/**
 * Detects whether a modal dialog or sheet currently owns focus without
 * statically importing `useModalDialog` (which lives in the `lazy-shared` chunk).
 */
export function isModalDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  const root =
    typeof document.getElementById === "function"
      ? (document.getElementById("root") as (HTMLElement & { inert?: boolean }) | null)
      : null;
  if (root?.inert) return true;
  if (typeof document.querySelector === "function") {
    return Boolean(
      document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'),
    );
  }
  return false;
}

/**
 * Moves programmatic focus to `<main id="main-content" tabIndex={-1}>` without
 * scrolling the outer shell, unless a modal dialog is currently open.
 */
export function focusMainContent(): boolean {
  if (typeof document === "undefined" || isModalDialogOpen()) return false;
  const main =
    typeof document.getElementById === "function"
      ? (document.getElementById("main-content") as HTMLElement | null)
      : null;
  if (main && typeof main.focus === "function" && main.isConnected !== false) {
    main.focus({ preventScroll: true });
    return true;
  }
  return false;
}

export interface UseRouteAccessibilityOptions {
  authenticated?: boolean;
  isAdmin?: boolean;
  loading?: boolean;
}

/**
 * Centralized route-accessibility hook mounted in `App.tsx`.
 *
 * - Keeps `document.title` synchronized on initial render, every route change,
 *   and every `i18n.language` change (WCAG 2.1 SC 2.4.2).
 * - Announces client-side route transitions politely via `LiveAnnouncer`
 *   (WCAG 2.1 SC 4.1.3), skipping initial load, query-only changes, and
 *   language-only changes.
 * - Moves focus to `#main-content` via `requestAnimationFrame` with
 *   `focus({ preventScroll: true })` on client-side route transitions
 *   (WCAG 2.1 SC 2.4.3), skipping when a modal dialog is open, on initial
 *   deep links, or on same-route query changes.
 */
export function useRouteAccessibility(
  options: UseRouteAccessibilityOptions = {},
): RouteMetadata {
  const { authenticated, isAdmin, loading = false } = options;
  const location = useLocation();
  const { t, i18n } = useTranslation();
  const { announce } = useLiveAnnouncer();

  const normalizedPathname = normalizePathname(location.pathname);
  const metadata = resolveRouteMetadata(normalizedPathname, {
    authenticated,
    isAdmin,
    loading,
  });

  const metadataRef = useRef(metadata);
  metadataRef.current = metadata;
  const tRef = useRef(t);
  tRef.current = t;
  const announceRef = useRef(announce);
  announceRef.current = announce;

  // Keep document.title synchronized on initial render, route changes, and locale switches.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTitle = () => {
      document.title = formatRouteDocumentTitle(metadataRef.current, i18n.t.bind(i18n));
    };
    document.title = formatRouteDocumentTitle(metadata, t);
    if (typeof i18n.on === "function" && typeof i18n.off === "function") {
      i18n.on("languageChanged", syncTitle);
      return () => {
        i18n.off("languageChanged", syncTitle);
      };
    }
    return undefined;
  }, [metadata, t, i18n, i18n.language]);

  // Announce client-side route changes and move focus to #main-content.
  const prevPathnameRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const cancelPendingFocus = () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    if (prevPathnameRef.current === null) {
      prevPathnameRef.current = normalizedPathname;
      return cancelPendingFocus;
    }

    if (loading) {
      prevPathnameRef.current = normalizedPathname;
      return cancelPendingFocus;
    }

    if (prevPathnameRef.current === normalizedPathname) {
      return cancelPendingFocus;
    }

    prevPathnameRef.current = normalizedPathname;

    const announcement = formatRouteAnnouncement(metadataRef.current, tRef.current);
    announceRef.current(announcement, "polite");

    cancelPendingFocus();
    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        focusMainContent();
      });
    } else {
      focusMainContent();
    }

    return cancelPendingFocus;
  }, [normalizedPathname, loading]);

  return metadata;
}
