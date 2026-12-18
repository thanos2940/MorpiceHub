import { Suspense, lazy, useEffect, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";

import { hasSignedInHint, useAuth } from "./auth";
import { Ambient } from "./components/Ambient";
import ErrorBoundary from "./components/ErrorBoundary";
import Layout, { BrandMark } from "./components/Layout";
import { SkipToContentLink } from "./components/SkipToContentLink";
import { Spinner } from "./components/Icons";
import { OfflineBanner } from "./components/OfflineBanner";
import { clearReturnPath, peekReturnPath, saveReturnPath } from "./utils/returnPath";
// Split off route pages so signed-out visitors on /login or /guides never
// download ChatPage, and signed-in users never download LoginPage, Guides,
// or owner-only dashboards on initial load.
const LazyChatPage = lazy(() => import("./pages/Chat"));
let preloadedChatPage: ComponentType<{ active?: boolean }> | null = null;
function ChatPage({ active }: { active?: boolean }) {
  const Component = preloadedChatPage ?? LazyChatPage;
  return <Component active={active} />;
}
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
  chat: () =>
    import("./pages/Chat").then((mod) => {
      preloadedChatPage = mod.default;
      return mod;
    }),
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

  if (!PUBLIC_ROUTE_CHUNK_KEYS.has(key) && !signedInHint) {
    if (key === "chat") {
      // Unhinted visits to "/" may still hold a valid session cookie (cold
      // mobile visit) or receive 401 and fall back to LoginPage. Prefetch the
      // lightweight Chat landing shell in parallel with Login so neither blocks
      // or defers the other.
      const loaders = [prefetchers.chat, prefetchers.login].filter(
        (fn): fn is () => Promise<unknown> => typeof fn === "function",
      );
      if (loaders.length === 0) return null;
      return Promise.all(loaders.map((fn) => fn().catch(() => undefined)));
    }
    // Skip other authenticated chunks when signed out to avoid bandwidth contention.
    return null;
  }

  const loader = prefetchers[key];
  if (!loader) return null;
  // Swallow network/offline rejections during speculative prefetch; React.lazy
  // and ErrorBoundary will handle real load failures once auth settles.
  return loader().catch(() => undefined);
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

function RouteFallback() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-live="polite" className="flex min-h-0 flex-1 items-center justify-center p-10">
      <Spinner className="h-6 w-6 text-label-3" />
      <span className="sr-only">{t("common.loading", { defaultValue: "Loading…" })}</span>
    </div>
  );
}

export default function App() {
  const { t } = useTranslation();
  const { user, loading } = useAuth();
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

  if (loading) {
    // Same mark, size and place as the launch image and the boot screen in
    // index.html, so starting the app reads as one continuous picture. The
    // spinner hangs below it without moving it off centre.
    return (
      <>
        <OfflineBanner />
        <div role="status" aria-live="polite" className="relative flex h-full items-center justify-center bg-canvas">
          <BrandMark size={72} />
          <Spinner className="absolute left-1/2 top-[calc(50%+68px)] h-5 w-5 -translate-x-1/2 text-label-3" />
          <span className="sr-only">{t("common.loading", { defaultValue: "Loading…" })}</span>
        </div>
      </>
    );
  }

  if (!user) {
    return (
      <>
        <OfflineBanner />
        {/* Signed-out screens have no shell, so they bring their own scroller
         (the document itself never scrolls — see index.css). */}
        <div className="relative h-full overflow-hidden bg-canvas">
          <Ambient />
          <SkipToContentLink />
          <main
            id="main-content"
            tabIndex={-1}
            className="relative z-[1] h-full overflow-y-auto overflow-x-hidden overscroll-contain focus:outline-none"
          >
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<RouteFallback />}>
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
      </>
    );
  }

  // Once the user has visited "/" in this session, ChatPage stays mounted
  // while other tabs are open so conversations, active streams, and scroll
  // position survive tab switches. Deep links to non-chat routes defer
  // mounting ChatPage until the user actually opens "/".
  const shouldMountChat = hasVisitedChat || onChat;
  const section = location.pathname.split("/")[1] ?? "";

  return (
    <>
      <OfflineBanner />
      <Layout>
      {shouldMountChat && (
        <div className={onChat ? "flex h-full min-h-0 flex-1 flex-col overflow-hidden" : "hidden"}>
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<RouteFallback />}>
              <ChatPage active={onChat} />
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
    </>
  );
}
