import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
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

import { hasSignedInHint, useAuth } from "./auth";
import {
  prefetchBootData,
  prefetchRouteChunk,
  prefetchRouteIntent,
  resolveRouteChunkKey,
  type BootDataPrefetchOptions,
  type RouteChunkKey,
  type RouteIntentPrefetchOptions,
} from "./prefetch";
import { Ambient } from "./components/Ambient";
import {
  ChatNavigationContext,
  normalizeBasename,
  resolveChatHref,
  type ChatNavigationContextValue,
} from "./components/ChatNavigationContext";
import ErrorBoundary from "./components/ErrorBoundary";
import Layout, { BrandMark } from "./components/Layout";
import { SkipToContentLink } from "./components/SkipToContentLink";
import { Spinner } from "./components/Icons";
import { RowsSkeleton } from "./components/RowsSkeleton";
import { StatusBannerSlot, useActiveStatusBanner } from "./components/StatusBannerSlot";
import { useRouteAccessibility } from "./hooks/useRouteAccessibility";
import { retryableLazy } from "./utils/retryableLazy";
import { clearReturnPath, peekReturnPath, saveReturnPath } from "./utils/returnPath";
import type { ChatPageProps } from "./pages/Chat";
// Split off route pages so signed-out visitors on /login or /guides never
// download ChatPage, and signed-in users never download LoginPage, Guides,
// or owner-only dashboards on initial load.
const ChatPage = retryableLazy(() => import("./pages/Chat"));
const LoginPage = retryableLazy(() => import("./pages/Login"));
const RequestsPage = retryableLazy(() => import("./pages/Requests"));
const SubtitlesPage = retryableLazy(() => import("./pages/Subtitles"));
const GuidesPage = retryableLazy(() => import("./pages/Guides"));
const AdminPage = retryableLazy(() => import("./pages/Admin"));
const AccountPage = retryableLazy(() => import("./pages/Account"));

export {
  prefetchBootData,
  prefetchRouteChunk,
  resolveRouteChunkKey,
  type BootDataPrefetchOptions,
  type RouteChunkKey,
};

const ROUTE_CHUNK_RESETTERS: Record<RouteChunkKey, () => void> = {
  chat: ChatPage.reset,
  login: LoginPage.reset,
  requests: RequestsPage.reset,
  subtitles: SubtitlesPage.reset,
  account: AccountPage.reset,
  admin: AdminPage.reset,
  guides: GuidesPage.reset,
};

function resetSignedOutRouteChunk(pathname: string): void {
  const key = resolveRouteChunkKey(pathname);
  if (key === "guides") {
    GuidesPage.reset();
  } else {
    LoginPage.reset();
  }
}

function resetAuthenticatedSubRouteChunk(pathname: string): void {
  const key = resolveRouteChunkKey(pathname);
  if (key && key !== "chat") {
    ROUTE_CHUNK_RESETTERS[key]();
  }
}

function prefetchTabRoute(pathname: string, options?: RouteIntentPrefetchOptions): void {
  void prefetchRouteIntent(pathname, options);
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
  basename?: string;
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
  basename,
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

  const resolvedBasename = normalizeBasename(basename ?? import.meta.env.BASE_URL);

  const navigationValue = useMemo<ChatNavigationContextValue>(
    () => ({
      navigate: stableNavigate,
      resolveHref: (to: To) => resolveChatHref(to, resolvedBasename),
    }),
    [stableNavigate, resolvedBasename],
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
    <ChatNavigationContext.Provider value={navigationValue}>
      <ChatComponent
        active={active}
        location={snapshotRef.current.location}
        navigationType={snapshotRef.current.navigationType}
        navigate={stableNavigate}
      />
    </ChatNavigationContext.Provider>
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

  // Kick off the pathname-matched lazy chunk on boot (whether loading starts
  // true or false via cached-user hydration) so the route bundle downloads in
  // parallel with GET /api/auth/me instead of serially.
  const hasPrefetchedBootChunkRef = useRef(false);
  useEffect(() => {
    if (!loading && hasPrefetchedBootChunkRef.current) return;
    hasPrefetchedBootChunkRef.current = true;
    void prefetchRouteChunk(location.pathname);
  }, [loading, location.pathname]);

  // Kick off public config and hinted route data fetches on boot in parallel
  // with GET /api/auth/me so mounted screens read warm cache or in-flight
  // promises even when loading starts as false.
  const hasPrefetchedBootDataRef = useRef(false);
  useEffect(() => {
    if (!loading && hasPrefetchedBootDataRef.current) return;
    hasPrefetchedBootDataRef.current = true;
    void prefetchBootData(location.pathname, location.search);
  }, [loading, location.pathname, location.search]);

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

  useRouteAccessibility({
    authenticated: Boolean(user),
    isAdmin: user?.role === "admin",
    loading: loading || holdingOfflineSession,
  });

  if (loading || holdingOfflineSession) {
    // Same mark, size and place as the launch image and the boot screen in
    // index.html, so starting the app reads as one continuous picture. The
    // spinner hangs below it without moving it off centre.
    return (
      <div
        data-status-banner={hasStatusBanner ? "active" : undefined}
        className="relative flex h-full w-full flex-col overflow-hidden bg-canvas"
        style={{ paddingLeft: "var(--safe-left)", paddingRight: "var(--safe-right)" }}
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
        style={{ paddingLeft: "var(--safe-left)", paddingRight: "var(--safe-right)" }}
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
          <ErrorBoundary
            resetKey={location.pathname}
            onRetry={() => resetSignedOutRouteChunk(location.pathname)}
          >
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
          <ErrorBoundary resetKey={onChat ? "chat" : "hidden"} onRetry={ChatPage.reset}>
            <Suspense fallback={<RouteFallback />}>
              <ChatRouterBridge active={onChat} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {!onChat && (
        <ErrorBoundary
          resetKey={location.pathname}
          onRetry={() => resetAuthenticatedSubRouteChunk(location.pathname)}
        >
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
