import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
  type NavigateFunction,
  type NavigateOptions,
  type NavigationType,
  type To,
} from "react-router-dom";

import { api } from "./api";
import { prefetchAppConfig } from "./appConfig";
import { hasSignedInHint, useAuth } from "./auth";
import { Ambient } from "./components/Ambient";
import ErrorBoundary from "./components/ErrorBoundary";
import Layout, { BrandMark } from "./components/Layout";
import { SkipToContentLink } from "./components/SkipToContentLink";
import { Spinner } from "./components/Icons";
import { RowsSkeleton } from "./components/RowsSkeleton";
import { StatusBannerSlot, useActiveStatusBanner } from "./components/StatusBannerSlot";
import { clearReturnPath, peekReturnPath, saveReturnPath } from "./utils/returnPath";
import type { ChatPageProps } from "./pages/Chat";
// Split off route pages so signed-out visitors on /login or /guides never
// download ChatPage, and signed-in users never download LoginPage, Guides,
// or owner-only dashboards on initial load.
const ChatPage = lazy(() => import("./pages/Chat"));
const LoginPage = lazy(() => import("./pages/Login"));
const RequestsPage = lazy(() => import("./pages/Requests"));
const SubtitlesPage = lazy(() => import("./pages/Subtitles"));
const GuidesPage = lazy(() => import("./pages/Guides"));
const AdminPage = lazy(() => import("./pages/Admin"));
const AccountPage = lazy(() => import("./pages/Account"));

export type RouteChunkKey =
  | "chat"
  | "login"
  | "requests"
  | "subtitles"
  | "account"
  | "admin"
  | "guides";

const ROUTE_PREFETCHERS: Record<RouteChunkKey, () => Promise<unknown>> = {
  chat: () => import("./pages/Chat"),
  login: () => import("./pages/Login"),
  requests: () => import("./pages/Requests"),
  subtitles: () => import("./pages/Subtitles"),
  account: () => import("./pages/Account"),
  admin: () => import("./pages/Admin"),
  guides: () => import("./pages/Guides"),
};

/**
 * Resolve the route chunk key for a router-relative pathname so we can
 * prefetch the target lazy module in parallel with GET /api/auth/me.
 */
export function resolveRouteChunkKey(pathname: string): RouteChunkKey | null {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname || "/";

  if (normalized === "/") return "chat";
  if (normalized === "/login") return "login";
  if (normalized === "/requests") return "requests";
  if (normalized === "/subtitles") return "subtitles";
  if (normalized === "/account") return "account";
  if (normalized === "/status") return "admin";
  if (normalized === "/admin") return "admin";
  if (normalized === "/guides" || normalized.startsWith("/guides/")) return "guides";
  return null;
}

const PUBLIC_ROUTE_CHUNK_KEYS = new Set<RouteChunkKey>(["login", "guides"]);

export function prefetchRouteChunk(
  pathname: string,
  prefetchers: Partial<Record<RouteChunkKey, () => Promise<unknown>>> = ROUTE_PREFETCHERS,
  signedInHint: boolean = hasSignedInHint(),
): Promise<unknown> | null {
  const key = resolveRouteChunkKey(pathname);
  if (!key) return null;

  let targetKey: RouteChunkKey | null = key;
  if (!PUBLIC_ROUTE_CHUNK_KEYS.has(key) && !signedInHint) {
    // Signed-out visits to "/" land on Login once /api/auth/me returns 401;
    // skip Chat and other authenticated chunks to avoid bandwidth contention.
    targetKey = key === "chat" ? "login" : null;
  }
  if (!targetKey) return null;

  const loader = prefetchers[targetKey];
  if (!loader) return null;
  // Swallow network/offline rejections during speculative prefetch; React.lazy
  // and ErrorBoundary will handle real load failures once auth settles.
  return loader().catch(() => undefined);
}

export interface BootDataPrefetchOptions {
  signedInHint?: boolean;
  online?: boolean;
}

/**
 * Prefetch public app config and signed-in-hinted shell + active route GETs
 * in parallel with GET /api/auth/me so mounted screens read warm cache entries
 * or join in-flight promises instead of waiting for a second round trip.
 */
const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

export function prefetchBootData(
  pathname: string,
  options: BootDataPrefetchOptions = {},
): Promise<unknown> | null {
  const online =
    options.online ?? (typeof navigator === "undefined" || navigator.onLine !== false);
  if (!online) return null;

  const signedInHint = options.signedInHint ?? hasSignedInHint();
  const tasks: Promise<unknown>[] = [prefetchAppConfig()];

  if (signedInHint) {
    const key = resolveRouteChunkKey(pathname);
    if (key && key !== "login") {
      if (key !== "subtitles") {
        tasks.push(api.unseenSubtitles().catch(() => undefined));
      }
      if (key === "chat") {
        tasks.push(
          api.myStatus().catch(() => undefined),
          api.downloads().catch(() => undefined),
        );
        // Only the desktop sidebar shows History straight away. Phones load it
        // when the drawer opens, and the landing alerts wait for idle time.
        if (typeof window !== "undefined" && window.matchMedia?.(DESKTOP_MEDIA_QUERY).matches) {
          tasks.push(api.conversations().catch(() => undefined));
        }
      } else if (key === "requests") {
        tasks.push(
          api.myRequests().catch(() => undefined),
          api.mySubtitles().catch(() => undefined),
          api.leavingSoon().catch(() => undefined),
        );
      } else if (key === "subtitles") {
        tasks.push(api.mySubtitles().catch(() => undefined));
      } else if (key === "admin") {
        tasks.push(api.adminOverview().catch(() => undefined));
      }
    }
  }

  return Promise.all(tasks).then(() => undefined);
}

function prefetchTabRoute(pathname: string): void {
  void prefetchRouteChunk(pathname);
}

export function shouldHoldOfflineSession(
  user: unknown,
  offline: boolean,
  pathname: string,
  signedInHint: boolean = hasSignedInHint(),
): boolean {
  if (user || !offline || !signedInHint) return false;
  return pathname !== "/guides" && !pathname.startsWith("/guides/");
}

function SignedOutLoginGate() {
  const location = useLocation();

  useEffect(() => {
    saveReturnPath(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);

  return <LoginPage />;
}

function AuthCallbackRedirect() {
  const target = peekReturnPath() ?? "/";

  useEffect(() => {
    clearReturnPath();
  }, []);

  return <Navigate to={target} replace />;
}

export function RouteFallback({
  variant = "signed-in",
}: {
  variant?: "signed-in" | "signed-out";
} = {}) {
  const { t } = useTranslation();
  const isSignedOut = variant === "signed-out";
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t("common.loading", { defaultValue: "Loading…" })}
      className={`flex min-h-full flex-1 flex-col ${
        isSignedOut ? "pb-[calc(var(--safe-bottom)+32px)]" : "pb-tabbar"
      }`}
    >
      <div className="sticky top-0 z-30 shrink-0 pt-nav-safe" aria-hidden="true">
        <div className="pt-2">
          <div className="mx-auto flex h-14 w-full max-w-3xl items-center px-5 sm:px-6 lg:px-8" />
        </div>
      </div>

      <div
        aria-hidden="true"
        className="mx-auto w-full max-w-3xl px-5 pb-5 pt-1 sm:px-6 lg:px-8"
      >
        <div className="skeleton h-9 w-44 rounded-lg" />
      </div>

      <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
        <RowsSkeleton count={isSignedOut ? 3 : 4} decorative />
      </div>
      <span className="sr-only">{t("common.loading", { defaultValue: "Loading…" })}</span>
    </div>
  );
}

export interface ChatRouterBridgeProps {
  active: boolean;
  ChatComponent?: ComponentType<ChatPageProps>;
}

/**
 * Active-gated router bridge for the persistently mounted ChatPage.
 *
 * React Router's `useLocation`, `useNavigationType`, and `useNavigate` all
 * subscribe to `LocationContext` under `<BrowserRouter>`. Keeping those hooks
 * here and freezing the passed route snapshot whenever `active` is `false`
 * allows `React.memo(ChatPage)` to bail out completely on non-chat navigations
 * and `setSearchParams` updates while delivering fresh route state on return.
 */
export function ChatRouterBridge({
  active,
  ChatComponent = ChatPage,
}: ChatRouterBridgeProps) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();

  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const stableNavigate = useCallback<NavigateFunction>(
    ((to: To | number, options?: NavigateOptions) => {
      if (typeof to === "number") {
        navigateRef.current(to);
      } else {
        navigateRef.current(to, options);
      }
    }) as NavigateFunction,
    [],
  );

  const snapshotRef = useRef<{
    location: Location;
    navigationType: NavigationType;
  }>({
    location,
    navigationType,
  });

  if (
    active &&
    (snapshotRef.current.location !== location ||
      snapshotRef.current.navigationType !== navigationType)
  ) {
    snapshotRef.current = {
      location,
      navigationType,
    };
  }

  return (
    <ChatComponent
      active={active}
      location={snapshotRef.current.location}
      navigationType={snapshotRef.current.navigationType}
      navigate={stableNavigate}
    />
  );
}

export default function App() {
  const { t } = useTranslation();
  const { user, loading, offline } = useAuth();
  const hasStatusBanner = useActiveStatusBanner() !== null;
  const location = useLocation();
  const onChat = location.pathname === "/";
  const [hasVisitedChat, setHasVisitedChat] = useState(
    () => location.pathname === "/",
  );

  // Kick off the pathname-matched lazy chunk while GET /api/auth/me is in
  // flight so the route bundle downloads in parallel instead of serially.
  useEffect(() => {
    if (!loading) return;
    void prefetchRouteChunk(location.pathname);
  }, [loading, location.pathname]);

  // Kick off public config and hinted route data fetches in parallel with
  // GET /api/auth/me so mounted screens read warm cache or in-flight promises.
  useEffect(() => {
    if (!loading) return;
    void prefetchBootData(location.pathname);
  }, [loading, location.pathname]);

  // Latch hasVisitedChat on the first signed-in visit to "/" and clear it on
  // sign-out so a later sign-in on a non-chat deep link never mounts a stale
  // hidden ChatPage.
  useEffect(() => {
    if (!user) {
      setHasVisitedChat(false);
      return;
    }
    if (onChat) {
      setHasVisitedChat(true);
    }
  }, [user, onChat]);

  const holdingOfflineSession = shouldHoldOfflineSession(user, offline, location.pathname);

  if (loading || holdingOfflineSession) {
    // Same mark, size and place as the launch image and the boot screen in
    // index.html, so starting the app reads as one continuous picture. The
    // spinner hangs below it without moving it off centre.
    return (
      <div
        data-status-banner={hasStatusBanner ? "active" : undefined}
        className="relative flex h-full w-full flex-col overflow-hidden bg-canvas"
      >
        <StatusBannerSlot />
        <div role="status" aria-live="polite" className="relative flex min-h-0 flex-1 items-center justify-center">
          <BrandMark size={72} />
          {loading && (
            <>
              <Spinner className="absolute left-1/2 top-[calc(50%+68px)] h-5 w-5 -translate-x-1/2 text-label-3" />
              <span className="sr-only">{t("common.loading", { defaultValue: "Loading…" })}</span>
            </>
          )}
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div
        data-status-banner={hasStatusBanner ? "active" : undefined}
        className="relative flex h-full w-full flex-col overflow-hidden bg-canvas"
      >
        {/* Signed-out screens have no shell, so they bring their own scroller
         (the document itself never scrolls — see index.css). */}
        <Ambient />
        <SkipToContentLink />
        <StatusBannerSlot />
        <main
          id="main-content"
          tabIndex={-1}
          className="relative z-[1] flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain focus:outline-none"
        >
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<RouteFallback variant="signed-out" />}>
              <Routes>
                {/* Guides stay readable signed-out: someone who can't get Plex
                    working yet still needs the setup guide. */}
                <Route path="/guides" element={<GuidesPage />} />
                <Route path="/guides/:guideId" element={<GuidesPage />} />
                <Route path="*" element={<SignedOutLoginGate />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    );
  }

  // Once the user has visited "/" in this session, ChatPage stays mounted
  // while other tabs are open so conversations, active streams, and scroll
  // position survive tab switches. Deep links to non-chat routes defer
  // mounting ChatPage until the user actually opens "/".
  const shouldMountChat = hasVisitedChat || onChat;
  const section = location.pathname.split("/")[1] ?? "";

  return (
    <Layout prefetchRoute={prefetchTabRoute}>
      {shouldMountChat && (
        <div className={onChat ? "flex h-full min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}>
          <ErrorBoundary resetKey={onChat ? "chat" : "hidden"}>
            <Suspense fallback={<RouteFallback />}>
              <ChatRouterBridge active={onChat} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {!onChat && (
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<RouteFallback />}>
            {/* Keyed by section, not full path: moving within Guides keeps
                its own state and animates its own steps. */}
            <div key={section} className="flex min-h-full flex-col">
              <Routes>
                <Route path="/requests" element={<RequestsPage />} />
                <Route path="/subtitles" element={<SubtitlesPage />} />
                <Route path="/account" element={<AccountPage />} />
                {/* Consolidated owner operations: saved /status bookmarks redirect
                    to the Server & Streams view inside /admin. */}
                <Route
                  path="/status"
                  element={
                    user.role === "admin" ? (
                      <Navigate to="/admin?tab=streams" replace />
                    ) : (
                      <Navigate to="/" replace />
                    )
                  }
                />
                <Route path="/guides" element={<GuidesPage />} />
                <Route path="/guides/:guideId" element={<GuidesPage />} />
                <Route
                  path="/admin"
                  element={user.role === "admin" ? <AdminPage /> : <Navigate to="/" replace />}
                />
                {/* The Plex redirect lands here; restore any validated deep link
                    saved before sign-in, or fall back to chat. */}
                <Route path="/auth/callback" element={<AuthCallbackRedirect />} />
                <Route path="/login" element={<AuthCallbackRedirect />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </div>
          </Suspense>
        </ErrorBoundary>
      )}
      </Layout>
  );
}
